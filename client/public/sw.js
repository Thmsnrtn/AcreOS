// Bumped to v17 (2026-07-18): the v16 asset strategy was CACHE-FIRST for
// every non-API GET — including hashed JS route chunks. Across several
// same-day deploys that served a Frankenstein app: fresh main bundle, stale
// or missing lazy chunks, which rendered the founder doors as BLANK pages on
// any browser profile with the SW installed (private windows, with no SW,
// worked — the tell). v17 flips assets to NETWORK-FIRST with cache fallback
// (see the fetch handler): hashed assets are immutable per URL, so the HTTP
// cache already makes repeat loads fast; the SW cache now exists only as an
// offline fallback and can never serve a chunk newer deploys have replaced.
// The version bump forces every installed v16 worker to update, drop its
// caches on activate, and take over immediately (skipWaiting+clients.claim).
//
// v16 (2026-06-12): clean-slate bump chasing a stale-shell blank-Pax render.
// v15 (2026-06-04, AcreOS-Solene migration Wave 2): founder UI got the new
// 5-door surface + Solene chat; stale-v14 caches were serving the
// pre-migration shell. v14 (2026-05-29) added /api/field-scout/quick-add to
// the offline-queueable allowlist and bumped the IndexedDB version to 2.
const CACHE_NAME = 'acreos-v17';
const STATIC_CACHE = `${CACHE_NAME}-static`;
const API_CACHE = `${CACHE_NAME}-api`;

// IndexedDB key for the offline queue
const OFFLINE_DB_NAME = 'acreos-offline';
const OFFLINE_STORE = 'pending-requests';
// IndexedDB schema version. v1 had no onupgradeneeded migration logic
// beyond initial store creation — a future schema change would have
// landed on an opaque VersionError in every customer SW. v2 introduces
// an explicit `upgrade(oldVersion, db)` migration ladder so the next
// shape change has a real path, and so we exercise the upgrade path
// once while the store is empty enough to recover if anything goes
// wrong.
// v3 (A11-01): this DB is SHARED with the app hook
// (client/src/hooks/useOfflineSync.ts), which needs the 'cache' and
// 'mutations' stores while this worker needs 'pending-requests'. At v2
// both sides opened the same name at the same version with disjoint
// stores, so whichever opener ran first created only its own stores
// and the other side's transactions failed forever (no upgrade ever
// fires at an equal version). v3 unifies the schema: BOTH openers'
// upgrade paths create ALL THREE stores, so the DB is complete no
// matter who opens it first, and existing v2 databases gain the
// missing stores on the v3 upgrade.
const OFFLINE_DB_VERSION = 3;
// How the app asks for the queue to be sent: a message, and a BackgroundSync tag.
// The older two names still come from a page that has not reloaded yet. A worker
// from before 2026-12-31 knows only those, which is why the app no longer uses
// them (see SEND_KEPT_SAVES in client/src/hooks/useOfflineSync.ts).
const SEND_KEPT_SAVES = ['SEND_KEPT_SAVES', 'REPLAY_OFFLINE_QUEUE', 'acreos-offline-replay'];

// Offline field maps (W5b). Saved by client/src/lib/offline-map-store.ts;
// named WITHOUT the `acreos-` prefix so the activate step below (which clears
// every `acreos-*` cache but the current two) never wipes a saved area on a
// version bump. Hosts listed here are the sources whose terms allow offline
// caching (shared/map/offlineSources.ts, policy "allowed") — pinned equal by
// tests/unit/offlineMapSources.test.ts.
const OFFLINE_TILE_CACHE = 'offline-map-tiles-v1';
const OFFLINE_TILE_HOSTS = ['basemap.nationalmap.gov'];

const STATIC_ASSETS = [
  '/',
  '/manifest.json',
  '/favicon.png'
];

const CACHEABLE_API_ROUTES = [
  '/api/user',
  '/api/leads',
  '/api/properties',
  '/api/deals',
  '/api/team-members',
];

// The ONLY saves this worker keeps when the network fails: method + exact path.
// Each one is safe to send later, and none tells the user more than "kept".
//
// 2026-12-31: this was a list of prefixes ('/api/leads', '/api/conversations'),
// so it also caught everything UNDER them. A text (POST /api/leads/:id/sms), a
// phone call, a bulk delete or a lead edit made without signal was answered
// "202 OK", shown as sent or saved, and carried out later. Never go back to a
// prefix: a new route under it would be kept and replayed without anyone
// deciding that it should. A save that is not listed fails, and its screen
// says so.
const OFFLINE_QUEUEABLE = [
  // Drive Mode's "save this spot as a lead" (dead zones).
  ['POST', /^\/api\/field-scout\/quick-add$/],
  // Courthouse Mode's bid log (courthouses with no WiFi).
  ['POST', /^\/api\/tax-researcher\/listings\/\d+\/bid-log$/],
  // "You called or texted this lead from your phone" and how it went.
  ['POST', /^\/api\/leads\/\d+\/contact-event$/],
  // The phone inbox's swipe: marks a conversation handled.
  ['PATCH', /^\/api\/conversations\/\d+$/],
];

// A MULTIPART body is never queued (DEFECT-0164). The queue stores the body
// as request.text(), which decodes binary as UTF-8 and destroys it — so a
// DriveMode photo (POST /api/leads/:id/photos) was once mangled on the way in, answered 202 "Saved offline", and DriveMode
// toasted "Saved to the lead." over bytes that could never replay. An upload
// that cannot be queued fails honestly to its caller instead.
function isOfflineQueueable(method, pathname, contentType) {
  if ((contentType || '').toLowerCase().startsWith('multipart/')) return false;
  return OFFLINE_QUEUEABLE.some(([m, path]) => m === method && path.test(pathname));
}

function pathOf(entry) {
  return new URL(entry.url, 'https://kept.invalid').pathname;
}

// Is a kept row still one of the four? Asked again before it is sent.
function mayBeSent(entry) {
  const type = Object.entries(entry.headers || {}).find(([name]) => name.toLowerCase() === 'content-type');
  return isOfflineQueueable(entry.method, pathOf(entry), type && type[1]);
}

// ---------------------------------------------------------------------------
// IndexedDB helpers for offline queue
// ---------------------------------------------------------------------------

// OFF-DEF-1: single-flight guard for replay coalescing. Two concurrent
// replayOfflineQueue() invocations (BackgroundSync 'sync' event + window
// 'online' message, ~11-19ms apart per walk evidence) would otherwise
// snapshot the same rows before either deletes anything, sending every
// queued save twice. See hidden_files/walk-staging-offline-upgrade-2026-11.md
// Finding F1 for the proven effect (one queued quick-add → 2× POST 201 → two
// identical leads). A trigger arriving during a drain waits for that same
// promise; a trigger arriving after a drain completes starts a fresh drain.
let replayInFlight = null;
// OFF-DEF-2 §2C auth-blocked ceiling and OFF-DEF-1 §2A drain-pass bound.
// Module scope so reQueueHeldBack (a sibling function) can read them.
const MAX_AUTH_RETRIES = 10;
const AUTH_RETRY_WINDOW_DAYS = 7;
const MAX_DRAIN_PASSES = 3;

function mintIdempotencyKey() {
  return self.crypto?.randomUUID?.() || `k-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
}

// Schema migration ladder, run inside onupgradeneeded. Each step is
// idempotent and only applies between its source and current version,
// so a fresh install at v2 runs the same path as a v1 → v2 upgrade.
// When we bump OFFLINE_DB_VERSION to 3, add a `if (oldVersion < 3)`
// block here — DO NOT mutate the v1/v2 blocks (clients have already
// applied them).
function migrateOfflineDb(oldVersion, db, transaction) {
  if (oldVersion < 1) {
    // Initial schema. Auto-increment keys for FIFO replay order — the
    // replay loop opens a cursor and walks forward.
    if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
      db.createObjectStore(OFFLINE_STORE, { autoIncrement: true });
    }
  }
  if (oldVersion < 2) {
    // v2 is the scaffolded-migration commit. The store shape did not
    // change — every queued entry from v1 (CourthouseMode bids made
    // since 2026-05-26) keeps replaying without rewrite. We do exercise
    // the ladder so the first real schema change has a tested path.
    // No-op intentional: do not touch existing entries.
    void transaction; // no-op marker; reserved for future migrations
  }
  if (oldVersion < 3) {
    // v3 (A11-01): unified schema shared with useOfflineSync.ts. Create
    // whichever of the three stores this database is missing — a v2 DB
    // created by the SW lacks 'cache'+'mutations'; one created by the
    // app hook lacks 'pending-requests'. Shapes must stay identical to
    // the app hook's upgrade path.
    if (!db.objectStoreNames.contains(OFFLINE_STORE)) {
      db.createObjectStore(OFFLINE_STORE, { autoIncrement: true });
    }
    if (!db.objectStoreNames.contains('cache')) {
      db.createObjectStore('cache', { keyPath: 'key' });
    }
    if (!db.objectStoreNames.contains('mutations')) {
      const mutations = db.createObjectStore('mutations', { keyPath: 'id' });
      mutations.createIndex('timestamp', 'timestamp');
    }
  }
}

function openOfflineDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(OFFLINE_DB_NAME, OFFLINE_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      // event.target.transaction is the version-change transaction —
      // the only transaction inside which we can create/modify stores.
      const transaction = event.target.transaction;
      try {
        migrateOfflineDb(event.oldVersion || 0, db, transaction);
      } catch (err) {
        console.error('[SW] IndexedDB migration failed:', err);
        // Abort the version-change transaction so the DB stays at the
        // pre-upgrade version rather than half-migrating.
        if (transaction && typeof transaction.abort === 'function') {
          transaction.abort();
        }
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // OFF-DEF-1 §2E: auto-close on version change so a future upgrade
      // from the page side is not blocked by this SW's open handle. The
      // walk hit this: a mount-time replay left the SW holding an open v3
      // connection forever, blocking deleteDatabase during seeding.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    // A blocked upgrade means another tab still holds the v1 connection
    // open. Log so we can see this in the wild rather than silently
    // hanging the SW.
    req.onblocked = () => {
      console.warn('[SW] IndexedDB upgrade blocked — another tab is holding the previous version open');
    };
  });
}

// Tell open windows that the number of kept saves changed, so the banner
// (client/src/components/offline-indicator.tsx) can count again.
async function announceQueueChanged() {
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach((client) => client.postMessage({ type: 'OFFLINE_QUEUE_CHANGED' }));
}

// A dropped save is normally reported to an open window. When none is open it is
// counted here, in the store the app reads (and empties) when it next opens, so
// a save is never dropped silently. 'refused': the server said no. 'unsent-texts'
// and 'unsent-changes': kept by an earlier version, and never sent.
async function rememberDropped(what, count) {
  const db = await openOfflineDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('cache', 'readwrite');
      const store = tx.objectStore('cache');
      const read = store.get(what);
      read.onsuccess = () => store.put({ key: what, value: ((read.result && read.result.value) || 0) + count });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function queueOfflineRequest(entry) {
  const db = await openOfflineDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readwrite');
      const addReq = tx.objectStore(OFFLINE_STORE).add(entry);
      tx.oncomplete = () => resolve(addReq.result);
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function getAllOfflineRequests() {
  const db = await openOfflineDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readonly');
      const req = tx.objectStore(OFFLINE_STORE).getAll();
      req.onsuccess = () => resolve({ items: req.result, keys: [] });
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function getAllOfflineRequestsWithKeys() {
  const db = await openOfflineDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readonly');
      const store = tx.objectStore(OFFLINE_STORE);
      const items = [];
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          items.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        } else {
          resolve(items);
        }
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  } finally {
    db.close();
  }
}

async function deleteOfflineRequest(key) {
  const db = await openOfflineDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readwrite');
      tx.objectStore(OFFLINE_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function updateOfflineRequest(key, entry) {
  const db = await openOfflineDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readwrite');
      tx.objectStore(OFFLINE_STORE).put(entry, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

// OFF-DEF-2: read current CSRF token from cookie for fresh-header replay.
// Cookie Store API is available in Chromium service workers (the
// DriveMode/BackgroundSync target platform). Returns null if unavailable or
// the cookie is not present.
async function getCurrentCsrfToken() {
  if (typeof cookieStore === 'undefined') {
    // Cookie Store API not available (non-Chromium SW). The spec's fallback
    // is to leave the row queued and retry on next trigger — the app side
    // (which can read document.cookie) eventually drains it.
    return null;
  }
  try {
    const cookie = await cookieStore.get('csrf_token');
    return cookie ? decodeURIComponent(cookie.value) : null;
  } catch {
    return null;
  }
}

// The list decides what is SENT as well as what is kept. Before 2026-12-31 this
// worker kept texts, calls, deletes and edits too, and a phone can still be
// holding some. They are dropped before anything is sent, and said so.
async function dropWhatIsNotOnTheList() {
  const unsent = { texts: 0, changes: 0 };
  for (const { key, value } of await getAllOfflineRequestsWithKeys()) {
    if (mayBeSent(value)) continue;
    await deleteOfflineRequest(key);
    unsent[pathOf(value).endsWith('/sms') ? 'texts' : 'changes']++;
  }
  if (unsent.texts + unsent.changes === 0) return;
  const clients = await self.clients.matchAll({ type: 'window' });
  clients.forEach((client) => client.postMessage({ type: 'OFFLINE_NOT_SENT', ...unsent }));
  if (clients.length === 0) {
    for (const kind of ['texts', 'changes']) if (unsent[kind]) await rememberDropped(`unsent-${kind}`, unsent[kind]);
  }
}

// ---------------------------------------------------------------------------
// Replay queued requests when back online
// ---------------------------------------------------------------------------

async function replayOfflineQueue() {
  // OFF-DEF-1 §2A: single-flight guard. If a drain is already in progress,
  // coalesce to that same promise instead of starting a second concurrent
  // drain (which would snapshot the same rows before either deletes anything,
  // sending every queued save twice — walk F1). A trigger arriving after a
  // drain completes starts a fresh drain.
  if (replayInFlight) {
    console.log('[SW] Replay already in progress — coalescing');
    return replayInFlight;
  }

  // Keys of rows already handled (or re-queued) in this flight, so the
  // end-of-drain re-read only picks up rows queued mid-drain, never the
  // retryable rows this drain just re-queued.
  const seen = new Set();

  replayInFlight = (async () => {
    try {
      let successCount = 0;
      let stop = false;
      let pass = 0;
      await dropWhatIsNotOnTheList();

      // OFF-DEF-1 §2A: bounded end-of-drain re-read (<= MAX_DRAIN_PASSES) so
      // rows queued during a drain are drained in the same wake.
      while (pass < MAX_DRAIN_PASSES && !stop) {
        const items = (await getAllOfflineRequestsWithKeys()).filter((it) => !seen.has(it.key));
        if (items.length === 0) break;
        pass++;

        console.log(`[SW] Replaying ${items.length} offline request(s) (pass ${pass})`);

        for (const { key, value } of items) {
          seen.add(key);
          // OFF-DEF-1 §2C: mint/persist idempotency key for legacy rows that
          // lack one. Once persisted, all retries carry the same key.
          if (!value.idempotencyKey) {
            value.idempotencyKey = mintIdempotencyKey();
            await updateOfflineRequest(key, value);
          }

          // OFF-DEF-1 §2B: claim-then-send (delete before fetch). Crash
          // window trade-off is stated in the PR. Network errors re-queue.
          const claimedValue = { ...value };
          await deleteOfflineRequest(key);

          try {
            const outcome = await sendClaimed(claimedValue, true);
            if (outcome === 'success') successCount++;
          } catch (err) {
            // Network error: re-queue and stop draining (network still down)
            console.error(`[SW] Replay network error for ${claimedValue.url}:`, err);
            await reQueueRetryable(claimedValue);
            stop = true;
            break;
          }
        }
      }

      if (successCount > 0) {
        // Notify all open clients so the app can show "Synced N items" toast
        const clients = await self.clients.matchAll({ type: 'window' });
        clients.forEach((client) => {
          client.postMessage({
            type: 'OFFLINE_SYNC_COMPLETE',
            count: successCount,
          });
        });
      }
    } finally {
      replayInFlight = null;
      await announceQueueChanged();
    }
  })();

  return replayInFlight;

  // One place builds replay headers (OFF-DEF-2 §2B + OFF-DEF-1 §2C): stored
  // headers minus any stored x-csrf-token and idempotency-key (any case),
  // plus a fresh csrf cookie read and the queue-minted Idempotency-Key.
  async function buildReplayHeaders(entry) {
    const headers = {};
    for (const [name, val] of Object.entries(entry.headers || {})) {
      const lower = name.toLowerCase();
      if (lower === 'x-csrf-token' || lower === 'idempotency-key') continue;
      headers[name] = val;
    }
    headers['Idempotency-Key'] = entry.idempotencyKey;
    // How long it waited, so the server can date it when it was made.
    if (entry.queuedAt) headers['X-Kept-For-Seconds'] = String(Math.max(0, Math.round((Date.now() - entry.queuedAt) / 1000)));
    const csrfToken = await getCurrentCsrfToken();
    if (csrfToken) headers['x-csrf-token'] = csrfToken;
    return headers;
  }

  // Send a claimed row and apply the disposition table. Returns 'success'
  // or 'handled'. Throws on network error (caller re-queues).
  async function sendClaimed(entry, allowAuthRetry) {
    const response = await fetch(entry.url, {
      method: entry.method,
      headers: await buildReplayHeaders(entry),
      body: entry.body,
    });

    if (response.ok) {
      console.log(`[SW] Replayed offline request to ${entry.url}`);
      return 'success';
    }
    if (response.status === 401 || response.status === 403) {
      if (allowAuthRetry) {
        console.log(`[SW] Auth failure ${response.status} on ${entry.url} — retrying with fresh header`);
        return sendClaimed(entry, false);
      }
      await reQueueHeldBack(entry, 'OFFLINE_SYNC_AUTH_BLOCKED');
      return 'handled';
    }
    if (response.status === 409) {
      const body = await response.json().catch(() => ({}));
      if (body && body.error === 'IDEMPOTENCY_IN_PROGRESS') {
        console.log(`[SW] Idempotency in-progress for ${entry.url} — will retry`);
        await reQueueRetryable(entry);
      } else if (body && body.error === 'COMPANY_CHANGED') {
        // It was made in another company than the one now open. Kept, and sent
        // when that company is open again (shared/pageCompany.ts).
        await reQueueHeldBack(entry, 'OFFLINE_SYNC_OTHER_COMPANY');
      } else {
        await notifyPermanentFailure(entry, 409);
      }
      return 'handled';
    }
    if (response.status >= 400 && response.status < 500) {
      await notifyPermanentFailure(entry, response.status);
      return 'handled';
    }
    if (response.status >= 500) {
      console.log(`[SW] Server error ${response.status} for ${entry.url} — will retry`);
      await reQueueRetryable(entry);
      return 'handled';
    }
    // Anything else (3xx, unexpected): never silently drop a claimed row.
    console.warn(`[SW] Unexpected status ${response.status} for ${entry.url} — retaining`);
    await reQueueRetryable(entry);
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((client) => {
      client.postMessage({
        type: 'OFFLINE_SYNC_DEFERRED',
        url: entry.url,
        status: response.status,
        data: entry.data,
      });
    });
    return 'handled';
  }

  // Helper: re-queue a retryable entry (network error, 5xx, 409 in-progress)
  async function reQueueRetryable(entry) {
    const retries = (entry.retries || 0) + 1;
    seen.add(await queueOfflineRequest({ ...entry, retries }));
  }

  // Helper: re-queue an entry the server will take later (signed in again, or
  // back in its own company), with tracking
  async function reQueueHeldBack(entry, type) {
    const retries = (entry.retries || 0) + 1;
    const authRetries = (entry.authRetries || 0) + 1;
    const lastAuthFailureAt = Date.now();
    const firstAuthFailureAt = entry.firstAuthFailureAt || lastAuthFailureAt;

    const ageMs = lastAuthFailureAt - firstAuthFailureAt;
    const ageDays = ageMs / (1000 * 60 * 60 * 24);

    // Drop only after generous attempt ceiling
    if (authRetries >= MAX_AUTH_RETRIES && ageDays >= AUTH_RETRY_WINDOW_DAYS) {
      console.warn(`[SW] Dropping auth-blocked request ${entry.url} after ${authRetries} auth failures over ${ageDays.toFixed(1)} days`);
      await notifyPermanentFailure(entry, 403);
      return;
    }

    seen.add(await queueOfflineRequest({
      ...entry,
      retries,
      authRetries,
      lastAuthFailureAt,
      firstAuthFailureAt,
    }));

    // Said once: the person may work in the other company all day.
    if (type === 'OFFLINE_SYNC_OTHER_COMPANY' && authRetries > 1) return;

    // Distinct message for a held-back save (not permanent failure)
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((client) => {
      client.postMessage({
        type,
        url: entry.url,
        authRetries,
        data: entry.data,
      });
    });
  }

  // Helper: notify permanent failure
  async function notifyPermanentFailure(entry, status) {
    console.warn(`[SW] Dropped offline request ${entry.url} — permanent ${status}`);
    const clients = await self.clients.matchAll({ type: 'window' });
    if (clients.length === 0) await rememberDropped('refused', 1);
    clients.forEach((client) => {
      client.postMessage({
        type: 'OFFLINE_SYNC_FAILED',
        url: entry.url,
        status,
        data: entry.data,
      });
    });
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(STATIC_CACHE).then((cache) => {
      return cache.addAll(STATIC_ASSETS);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames
          .filter((name) => name.startsWith('acreos-') && name !== STATIC_CACHE && name !== API_CACHE)
          .map((name) => caches.delete(name))
      );
    })
  );
  self.clients.claim();
});

// A11-02: service workers never receive a Window 'online' event — the
// previous replay trigger, an 'online' listener registered on `self`,
// was dead code and queued requests only ever replayed by accident. Replay is
// now driven by two real triggers:
//   1. BackgroundSync: the app registers the 'SEND_KEPT_SAVES'
//      sync tag when it queues/goes online (where the browser supports
//      it), and the browser fires this 'sync' event on reconnect.
//   2. A 'SEND_KEPT_SAVES' postMessage from the app, sent from the
//      window 'online' handler in useOfflineSync.ts — the fallback that
//      works everywhere a window is open.
self.addEventListener('sync', (event) => {
  if (SEND_KEPT_SAVES.includes(event.tag)) {
    event.waitUntil(replayOfflineQueue());
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Intercept offline-queueable mutations (POST/PUT/PATCH)
  if (isOfflineQueueable(request.method, url.pathname, request.headers.get('content-type'))) {
    event.respondWith(
      request.clone().text().then(async (body) => {
        // One key from the first try on. The server may have recorded a save
        // whose answer never arrived; sent again under a new key, it is recorded twice.
        const idempotencyKey = request.headers.get('idempotency-key') || mintIdempotencyKey();
        const firstTry = new Headers(request.headers);
        firstTry.set('Idempotency-Key', idempotencyKey);
        const keyed = new Request(request, { headers: firstTry });
        try {
          return await fetch(keyed);
        } catch {
          // Network failure — queue for later
          // OFF-DEF-1 §2C + OFF-DEF-2 §2A: mint idempotency key at queue
          // time and strip x-csrf-token (session-scoped, never freeze it).
          const headers = Object.fromEntries(request.headers.entries());
          // Strip session-scoped headers (any case). The key is kept in the
          // entry's own field, so all retries share it.
          for (const name of Object.keys(headers)) {
            const lower = name.toLowerCase();
            if (lower === 'x-csrf-token' || lower === 'idempotency-key') delete headers[name];
          }

          await queueOfflineRequest({
            url: request.url,
            method: request.method,
            headers,
            body,
            queuedAt: Date.now(),
            data: { pathname: url.pathname },
            idempotencyKey,
            retries: 0,
          });
          await announceQueueChanged();
          return new Response(
            JSON.stringify({ offline: true, queued: true, message: 'Kept on this device — not yet saved to RangeMeridian' }),
            { status: 202, headers: { 'Content-Type': 'application/json' } }
          );
        }
      })
    );
    return;
  }

  if (request.method !== 'GET') return;

  // Saved offline tiles: answer from the offline cache first (a field visit
  // in airplane mode), else the network — and never copy live tiles into the
  // static cache, which is for the app shell.
  if (OFFLINE_TILE_HOSTS.includes(url.host)) {
    event.respondWith(
      caches.open(OFFLINE_TILE_CACHE)
        .then((cache) => cache.match(request.url, { ignoreVary: true }))
        .then((hit) => hit || fetch(request))
    );
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    const shouldCache = CACHEABLE_API_ROUTES.some(route => url.pathname.startsWith(route));

    if (shouldCache) {
      event.respondWith(
        fetch(request)
          .then((response) => {
            if (response.ok) {
              const clonedResponse = response.clone();
              caches.open(API_CACHE).then((cache) => {
                cache.put(request, clonedResponse);
              });
            }
            return response;
          })
          .catch(() => caches.match(request))
      );
    }
    return;
  }

  if (request.destination === 'document') {
    // Offline, a page saved for offline use (the field map, /offline-map.html)
    // is served as itself; anything else falls back to the app shell.
    event.respondWith(
      fetch(request).catch(async () => (await caches.match(request, { ignoreSearch: true })) || caches.match('/'))
    );
    return;
  }

  // Static assets: NETWORK-FIRST, cache as offline fallback only (v17).
  // The previous cache-first strategy served hashed JS chunks from the SW
  // cache forever — across rapid deploys that mixed bundle generations and
  // blanked lazily-loaded routes. Hashed URLs are immutable, so the browser
  // HTTP cache already gives repeat-visit speed; the SW copy exists solely
  // so the app shell can limp along offline.
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const clonedResponse = response.clone();
          caches.open(STATIC_CACHE).then((cache) => {
            cache.put(request, clonedResponse);
          });
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});

self.addEventListener('push', (event) => {
  if (!event.data) return;

  let data;
  try {
    data = event.data.json();
  } catch (e) {
    data = { title: 'RangeMeridian', body: event.data.text() };
  }

  const options = {
    body: data.body || 'New notification from RangeMeridian',
    icon: '/pwa-192x192.png',
    badge: '/favicon.png',
    vibrate: [100, 50, 100],
    data: {
      url: data.url || '/',
      ...data.data,
    },
    actions: data.actions || [],
    tag: data.tag || 'acreos-notification',
    renotify: !!data.renotify,
  };

  event.waitUntil(
    self.registration.showNotification(data.title || 'RangeMeridian', options)
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const url = event.notification.data?.url || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((clientList) => {
        for (const client of clientList) {
          if (client.url.includes(self.location.origin) && 'focus' in client) {
            client.focus();
            if (url !== '/') client.navigate(url);
            return;
          }
        }
        if (clients.openWindow) {
          return clients.openWindow(url);
        }
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (SEND_KEPT_SAVES.includes(event.data?.type)) {
    // A11-02: the app's window 'online' handler asks us to drain the
    // queue — service workers get no 'online' event of their own.
    event.waitUntil(replayOfflineQueue());
  }
  if (event.data?.type === 'CLEAR_CACHE') {
    caches.keys().then((names) => {
      names.forEach((name) => caches.delete(name));
    });
  }
});
