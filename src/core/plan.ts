// Turns "melt these keyframes, bloom these frames" into a frame sequence.
// Frame count never changes, so audio stays in sync.

import type { VopType } from "./m4v";

export interface BloomOp {
  /** Frame whose motion gets repeated (moved forward to the next P-frame if needed). */
  frame: number;
  /** How many following slots are overwritten with copies of it. */
  length: number;
}

export interface MoshPlan {
  /** I-frames to remove. Their slot gets a copy of a neighbouring P-frame. */
  melt: number[];
  bloom: BloomOp[];
}

export interface PlanResult {
  sequence: number[];
  melted: number[];
  blooms: { source: number; from: number; to: number }[];
  warnings: string[];
}

export function buildSequence(types: VopType[], plan: MoshPlan): PlanResult {
  const n = types.length;
  const seq = Array.from({ length: n }, (_, i) => i);
  const warnings: string[] = [];
  const melted: number[] = [];
  for (const t of types) if (t === "B") throw new Error("stream has B-frames; encode with -bf 0");

  const findP = (from: number, step: 1 | -1): number => {
    for (let j = from; j > 0 && j < n; j += step) if (types[j] === "P" || types[j] === "S") return j;
    return -1;
  };

  for (const k of [...new Set(plan.melt)].sort((a, b) => a - b)) {
    if (k <= 0 || k >= n) {
      warnings.push(`melt: frame ${k} out of range, skipped`);
      continue;
    }
    if (types[k] !== "I") {
      warnings.push(`melt: frame ${k} is a ${types[k]}-frame, not a keyframe; nothing to remove`);
      continue;
    }
    // Repeat the previous P-frame (continues shot A's motion for one frame); fall back to the next one.
    let rep = findP(k - 1, -1);
    if (rep < 0) rep = findP(k + 1, 1);
    if (rep < 0) {
      warnings.push(`melt: no P-frame near ${k}, skipped`);
      continue;
    }
    seq[k] = rep;
    melted.push(k);
  }

  const blooms: PlanResult["blooms"] = [];
  for (const b of [...plan.bloom].sort((a, b) => a.frame - b.frame)) {
    if (b.length <= 0) continue;
    let src = b.frame;
    if (src < 1) src = 1;
    if (types[src] !== "P" && types[src] !== "S") {
      const p = findP(src, 1);
      if (p < 0) {
        warnings.push(`bloom: no P-frame at or after ${b.frame}, skipped`);
        continue;
      }
      src = p;
    }
    const srcSeq = seq[src];
    const to = Math.min(n - 1, src + b.length);
    for (let s = src + 1; s <= to; s++) seq[s] = srcSeq;
    if (to > src) blooms.push({ source: srcSeq, from: src + 1, to });
  }

  return { sequence: seq, melted, blooms, warnings };
}
