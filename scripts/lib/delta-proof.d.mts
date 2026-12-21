/** Types for scripts/lib/delta-proof.mjs (see its header). */
export const DEFAULT_HANDOFF_FILES: string[];

export interface HandoffResult {
  file: string;
  missing: string[];
  extra: string[];
  markers: number;
}

export interface DeltaProof {
  ok: boolean;
  audited: string;
  candidate: string;
  auditedBase: string;
  candidateBase: string;
  files: string[];
  empty: boolean;
  onlyInAudited: string[];
  onlyInCandidate: string[];
  blobDiffs: string[];
  handoff: HandoffResult[];
}

export function proveDeltaUnchanged(opts: {
  cwd: string;
  audited: string;
  candidate: string;
  base?: string;
  handoffFiles?: string[];
}): DeltaProof;

export function formatDeltaProof(r: DeltaProof): string;
