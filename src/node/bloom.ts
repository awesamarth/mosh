import { open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { BLOOM_RADIUS, rateStr, type BloomOp, type M4VStream, type Rational } from "../core";
import { ffmpeg } from "./ffmpeg";

const PIXELS = 160 * 90;

/** Reject small quantization errors, isolated hot pixels and uniform exposure shifts. */
export function motionScore(prev: Uint8Array, curr: Uint8Array): number {
  let shift = 0;
  for (let i = 0; i < curr.length; i++) shift += curr[i] - prev[i];
  shift /= curr.length;
  let energy = 0;
  for (let i = 0; i < curr.length; i++) {
    energy += Math.min(24, Math.max(0, Math.abs(curr[i] - prev[i] - shift) - 2));
  }
  return energy / curr.length;
}

/** Probe each candidate as I P P P, using its own shot's I-frame as a common
 * reference. Measure only the repeats: a P-frame full of intra blocks may
 * change the picture dramatically once, then do nothing on subsequent copies.
 * This is a proxy for the broken decode, not a second full-timeline render. */
export async function measureBlooms(work: string, stream: M4VStream, fps: Rational, ops: BloomOp[]) {
  const { frames } = stream;
  const targets = new Set<number>();
  for (const { frame, length } of ops) {
    if (length <= 0) continue;
    const at = Math.max(0, frame);
    const center = frames[at]?.type === "I" ? at + 1 : at;
    for (let i = Math.max(1, center-BLOOM_RADIUS); i <= Math.min(frames.length-1, center+BLOOM_RADIUS); i++) {
      if (frames[i].type === "P" || frames[i].type === "S") targets.add(i);
    }
  }
  const scores = new Map<number, number>();
  const indices = [...targets].sort((a,b) => a-b);
  const path = join(work, "bloom-probe.m4v");
  let cursor = 0, anchor = frames[0];
  // Bound both thumbnail memory and scratch space for long edits.
  for (let start = 0; start < indices.length; start += 32) {
    const batch = indices.slice(start, start+32);
    const file = await open(path, "w");
    try {
      for (const index of batch) {
        while (cursor < index) {
          if (frames[cursor].type === "I") anchor = frames[cursor];
          cursor++;
        }
        const packet = frames[index].vop;
        await file.writeFile(anchor.prefix.length ? anchor.prefix : frames[0].prefix);
        await file.writeFile(anchor.vop);
        for (let i = 0; i < 3; i++) await file.writeFile(packet);
      }
    } finally { await file.close(); }
    const { stdout } = await ffmpeg([
      "-f", "m4v", "-framerate", rateStr(fps), "-i", path,
      "-vf", `setpts=N*${fps.den}/(${fps.num}*TB),scale=160:90:flags=area,format=gray`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "-",
    ]);
    await unlink(path);
    if (stdout.length !== batch.length * 4 * PIXELS) throw Error("bloom probe: unexpected frame count");
    const tile = (n: number) => stdout.subarray(n*PIXELS, (n+1)*PIXELS);
    batch.forEach((index, j) => {
      const p = j*4 + 1;
      scores.set(index, Math.min(motionScore(tile(p), tile(p+1)), motionScore(tile(p+1), tile(p+2))));
    });
  }
  return scores;
}
