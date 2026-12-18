#!/usr/bin/env node
/**
 * scripts/prove-delta-unchanged.mjs — prove a re-composed PR head carries
 * exactly the change that was audited (see scripts/lib/delta-proof.mjs).
 *
 *   npm run prove:delta -- <audited-head> <candidate-head> [--base origin/main]
 *
 * Fetch first, so both heads and the base exist locally.
 * Exits 0 proven, 1 not proven, 2 usage or git error.
 */
import { formatDeltaProof, proveDeltaUnchanged } from "./lib/delta-proof.mjs";

const args = process.argv.slice(2);
let base = "origin/main";
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--base") base = args[++i];
  else positional.push(args[i]);
}
if (positional.length !== 2 || !base) {
  process.stderr.write("usage: prove-delta-unchanged <audited-head> <candidate-head> [--base <ref>]\n");
  process.exit(2);
}

try {
  const r = proveDeltaUnchanged({ cwd: process.cwd(), audited: positional[0], candidate: positional[1], base });
  process.stdout.write(formatDeltaProof(r) + "\n");
  process.exit(r.ok ? 0 : 1);
} catch (err) {
  process.stderr.write(`prove-delta-unchanged: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}
