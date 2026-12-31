/**
 * When a save kept on a phone was really made (2026-12-31).
 *
 * The service worker keeps four saves while there is no signal and sends them
 * later, with how long each one waited (`client/public/sw.js`). It sends a
 * length of time, not a time of day, so a phone whose clock is wrong still
 * dates the save right.
 */
import type { Request } from "express";
import { clock } from "./clock";

const KEPT_FOR_HEADER = "x-kept-for-seconds";
/** Longer than anyone goes without signal; past this the figure is not believed. */
const LONGEST_WAIT_SECONDS = 60 * 24 * 60 * 60;

export function madeAt(req: Pick<Request, "headers">): Date {
  const now = clock.now();
  const sent = req.headers[KEPT_FOR_HEADER];
  if (typeof sent !== "string" || !/^\d{1,9}$/.test(sent)) return now;
  const seconds = Number(sent);
  return seconds <= LONGEST_WAIT_SECONDS ? new Date(now.getTime() - seconds * 1000) : now;
}
