/**
 * Whether this process has been asked to stop.
 *
 * A job that hands things over one by one (mail to a printer) asks between two
 * of them, so a restart finds the line between done and not done instead of
 * cutting through it.
 */
let stopping = false;

export function beginShutdown(): void {
  stopping = true;
}

export function isShuttingDown(): boolean {
  return stopping;
}
