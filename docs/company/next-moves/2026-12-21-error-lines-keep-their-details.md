## 2026-12-21 — An error line says what went wrong

**What was wrong**

`logger.error(text, second)` turned a plain object into text, so
`logger.error("job failed", { jobId, error })` was written in production as
"job failed" with the error "[object Object]". The job, the record and the reason
were gone. 137 of the server's 1,915 error lines are written that way. `info` and
`warn` always took an object.

An Error held inside the details of any line came out as `{}`, for the same kind of
reason. And details that carried a `message` of their own replaced the line's text.

**What changed**

- `logger.error` takes the shape `info` and `warn` take. A third argument is still
  joined on. An Error, a string or nothing at all is written as before.
- An Error anywhere in the details is written with its name, message and stack.
- A `message` in the details is the reason, not a new text for the line.
- Personal data and link secrets are masked in the details as they are in the text,
  including inside a nested Error.
- Details that can't be written out (a loop, a very large number) no longer
  throw at the caller: the line goes out and says so.

No call site changed. All 137 were listed: none names a password, a key or a whole
request body.

**Proof**

`tests/unit/errorLogKeepsItsDetails.test.ts` reads the console, the way the log
collector does, with the logger loaded as production and as development. Six of the seven
tests fail against the old logger, and eight deliberate breaks each turned one red.
247 of 247 tests over the logger and its masking pass.

`npm run check`: rc 0

**Left open**

- Lines already collected can't be repaired.
- The five code-scanning notes about user text in log lines, on `main` since
  before this, are the founder's to decide and are not touched here.
