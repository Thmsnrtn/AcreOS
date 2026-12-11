/**
 * Journey-proof harness — the spec registry.
 *
 * The staging CLI (`scripts/run-journey-walk.ts`) resolves `--spec <id>`
 * here. A vertical joins the harness by adding its spec module and one
 * line in this map — no CLI change, no runner change.
 */
import { wholesaleWalk } from "./wholesale";
import { notesWalk } from "./notes";
import { taxWalk } from "./tax";
import { onboardingWalks } from "./onboarding";
import { landWalk } from "./land";
import { buyAndHoldWalk } from "./buy-and-hold";
import type { WalkSpec } from "../walk-spec";

export const walkSpecs: Record<string, WalkSpec> = {
  wholesale: wholesaleWalk,
  notes: notesWalk,
  tax: taxWalk,
  // Bar (d): one onboarding + first-run walk per launch vertical
  // (onboarding-land, -notes, -wholesale, -buy-hold, -tax).
  ...onboardingWalks,
  land: landWalk,
  "buy-and-hold": buyAndHoldWalk,
};

export function getWalkSpec(id: string): WalkSpec {
  const spec = walkSpecs[id];
  if (!spec) {
    throw new Error(`unknown walk spec ${JSON.stringify(id)} — available: ${Object.keys(walkSpecs).join(", ")}`);
  }
  return spec;
}
