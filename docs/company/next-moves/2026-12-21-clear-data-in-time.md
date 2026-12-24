## 2026-12-21 — "Clear data" finishes instead of timing out

**What was wrong.** Settings, "Clear data" first works out which records hold on to others, so it can delete them in the right order. That one lookup took between 25 and 32 seconds on a database built from this repository, and the app stops any database statement at 30 seconds. So the button could fail with a server error, having deleted nothing, for an owner with one lead or ten thousand. It was found because the test that runs it passed or failed from one run to the next.

**What changed.** `loadBlockingEdges` in `server/services/orgDataClear.ts` reads Postgres's own list of foreign keys (`pg_constraint`) instead of joining four `information_schema` views. What gets deleted, and who may press the button, are unchanged.

**Proof.**
- Both queries were run on the same database and compared row by row: 416 rows each, no difference either way. The lookup went from 31.8 seconds to 0.4.
- The real-database test now fails if "Clear data" takes 15 seconds or more. With the old query put back it fails at 25.4 seconds; with the new one the whole run took 0.15 seconds.
- After the separate audit the test also holds an offer, a deal and a due-diligence item that block the delete, and a second organization with the same records. Ignoring the blocking links, or widening the delete to other organizations, passed before; each now fails it.
- Reading the wrong kind of foreign key (ones that only blank a field) fails the same test, because bought notes would be deleted.
- `npm run check`: rc 0

**Left open.** Not timed on staging or production, where the lookup may be faster or slower.
