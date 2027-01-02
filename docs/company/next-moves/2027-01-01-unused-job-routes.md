## 2027-01-01 — Four unused background-job routes are gone

**What was wrong.** The server answered four addresses under `/api/jobs` that added to its background-job queue or read from it. No screen and no outside integration used them, and the queue is for the server's own work.

**What changed.**
- The four routes are removed: `POST /api/jobs`, `GET /api/jobs`, `GET /api/jobs/stats` and `GET /api/jobs/:id`.
- `GET /api/jobs/health`, which screens read to show whether background work is running, stays.
- A test lists every file that may use the queue, and fails if a route does or if another `/api/jobs` address appears.

**Proof.** Putting a route back, in the same file or a new one, fails the test. The tests around it: 1380 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The queue still has handlers for email, webhook, payment and notification jobs, and nothing adds those jobs now. They can go in a clean-up.
