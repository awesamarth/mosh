// ffmpeg argument builders shared by every surface. Pure strings, no I/O.

export interface Rational {
  num: number;
  den: number;
}

const COMMON_RATES: Rational[] = [
  { num: 24000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30000, den: 1001 },
  { num: 30, den: 1 },
  { num: 48, den: 1 },
  { num: 50, den: 1 },
  { num: 60000, den: 1001 },
  { num: 60, den: 1 },
];

export function parseRate(s: string): Rational | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*$/.exec(s);
  if (!m) return null;
  const num = Number(m[1]);
  const den = m[2] ? Number(m[2]) : 1;
  if (!num || !den) return null;
  if (Number.isInteger(num) && Number.isInteger(den)) return { num, den };
  // decimal like 29.97
  const v = num / den;
  return snapRate({ num: Math.round(v * 1000), den: 1000 });
}

/** Phone footage reports odd averages (29.98, 59.87…); snap to the standard rate when within 0.5%. */
export function snapRate(r: Rational): Rational {
  const v = r.num / r.den;
  let nearest = r;
  let distance = v * 0.005;
  for (const c of COMMON_RATES) {
    const delta = Math.abs(c.num / c.den - v);
    if (delta < distance) {
      nearest = c;
      distance = delta;
    }
  }
  return nearest;
}

export const rateStr = (r: Rational) => (r.den === 1 ? `${r.num}` : `${r.num}/${r.den}`);
export const rateVal = (r: Rational) => r.num / r.den;
export const timeToFrame = (t: number, r: Rational) => Math.round((t * r.num) / r.den);
export const frameToTime = (f: number, r: Rational) => (f * r.den) / r.num;

export type Fit = "cover" | "contain" | "stretch";

/** Normalise any clip to the working size and constant frame rate. */
export function normalizeFilter(w: number, h: number, fps: Rational, fit: Fit): string {
  const scale =
    fit === "cover"
      ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
      : fit === "contain"
        ? `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`
        : `scale=${w}:${h}`;
  return `setpts=PTS-STARTPTS,fps=${rateStr(fps)},${scale},setsar=1,format=yuv420p`;
}

export type HealStyle = "blocks" | "fade" | "cut";

/**
 * Mask that hands the picture back from the moshed stream to the clean one during heal windows.
 * blocks: 16px macroblocks flip to clean in random order (the look of a decoder refreshing);
 * fade: plain crossfade. Built at 1 pixel per macroblock and scaled up, so it is cheap.
 * Returns a filter chain producing the mask from nothing (a color source).
 */
export function healMaskFilter(
  windows: { start: number; end: number }[],
  w: number,
  h: number,
  fps: Rational,
  duration: number,
  style: Exclude<HealStyle, "cut">,
  seed = 0,
): string {
  const bw = Math.ceil(w / 16);
  const bh = Math.ceil(h / 16);
  // progress 0..1 inside each window, 0 elsewhere
  const p = windows
    .map(({ start, end }) => `between(T,${start.toFixed(6)},${end.toFixed(6)})*(T-${start.toFixed(6)})/${(end - start).toFixed(6)}`)
    .join("+");
  const eased = `(${p || "0"})`;
  const smooth = `(${eased}*${eased}*(3-2*${eased}))`;
  const rnd = `mod(abs(sin(X*12.9898+Y*78.233+${seed}))*43758.5453,1)`;
  const expr = style === "blocks" ? `if(lt(${rnd},${smooth}),255,0)` : `255*${smooth}`;
  return [
    `color=c=black:s=${bw}x${bh}:r=${rateStr(fps)}:d=${duration.toFixed(6)}`,
    "format=yuv444p",
    `geq=lum='${expr}':cb='${expr}':cr='${expr}'`,
    `scale=${bw * 16}:${bh * 16}:flags=neighbor`,
    `crop=${w}:${h}:0:0`,
    "format=yuv420p",
  ].join(",");
}

/**
 * Encoder settings for a moshable stream: MPEG-4 Part 2, no B-frames, no automatic keyframes.
 * Keyframes appear only on frame 0 and at forced frames.
 */
export function moshEncodeArgs(quality: number, keyframes: number[], fps: Rational): string[] {
  const args = [
    "-c:v", "mpeg4",
    "-q:v", String(quality),
    "-g", "1000000",
    "-bf", "0",
    "-sc_threshold", "2147483647",
    "-strict", "experimental", // lifts the 600-frame GOP cap
    "-mbd", "rd",
    "-flags", "+mv4",
  ];
  // Force at half a frame early so the keyframe lands exactly on the requested frame.
  const times = [...new Set(keyframes)]
    .filter((f) => f > 0)
    .sort((a, b) => a - b)
    .map((f) => Math.max(0, frameToTime(f - 0.5, fps)).toFixed(6));
  if (times.length) args.push("-force_key_frames", times.join(","));
  return args;
}
