// Turns "melt these keyframes, bloom these frames" into a frame sequence.
// Frame count never changes, so audio stays in sync.

import type { VopType } from "./m4v";

export const BLOOM_RADIUS = 4;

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
  /** Decoded frame-change scores. Omit to repeat exact packets (legacy mode). */
  motion?: ReadonlyMap<number, number>;
}

export interface PlanResult {
  sequence: number[];
  melted: number[];
  blooms: { source: number; from: number; to: number }[];
  warnings: string[];
}

// Search only within the current run of predictive frames. Even a melted
// I-frame is a boundary: vectors from the other shot describe different motion.
function movingSource(types: VopType[], at: number, scores: ReadonlyMap<number, number>) {
  const candidates = [at];
  for (const step of [1, -1]) {
    for (let d = 1; d <= BLOOM_RADIUS; d++) {
      const f = at + d * step;
      if (types[f] !== "P" && types[f] !== "S") break;
      candidates.push(f);
    }
  }
  const score = (f: number) => scores.get(f) ?? 0;
  // A converted duplicate can contain small compression errors. Reject these
  // without forcing every intentional slow move to compete with a fast one.
  const peak = Math.max(...candidates.map(score));
  const floor = Math.max(0.06, Math.min(0.25, peak * 0.03));
  return candidates.filter(f => score(f) >= floor).sort((a,b) =>
    Math.abs(a-at) - Math.abs(b-at) || score(b) - score(a) || b-a
  )[0];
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
    const at = Math.max(0, b.frame);
    // Auto mode must not jump over a second cut in a one-frame shot.
    const src = plan.motion ? (types[at] === "I" ? at + 1 : at) : findP(Math.max(1, at), 1);
    if (types[src] !== "P" && types[src] !== "S") {
      warnings.push(`bloom: no eligible P-frame at f${at}, skipped`);
      continue;
    }
    const to = Math.min(n - 1, src + b.length);
    if (to <= src) {
      warnings.push(`bloom f${src}: no following frames to fill, skipped`);
      continue;
    }
    const srcSeq = plan.motion ? movingSource(types, src, plan.motion) : seq[src];
    if (srcSeq === undefined) {
      warnings.push(`bloom f${src}: no meaningful motion within ±${BLOOM_RADIUS} frames in this shot; skipped (use --bloom-mode exact to force)`);
      continue;
    }
    for (let s = src + 1; s <= to; s++) seq[s] = srcSeq;
    blooms.push({ source: srcSeq, from: src + 1, to });
  }

  return { sequence: seq, melted, blooms, warnings };
}
