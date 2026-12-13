// Spectral-flux onset detection: find hits, drops and swells in music to time melts and blooms to.

export interface Onset {
  time: number;
  /** Relative strength, 0..1 (1 = strongest onset in the track). */
  strength: number;
}

export interface OnsetOptions {
  /** Minimum gap between reported onsets, seconds. */
  minGap?: number;
  /** Keep only the N strongest (result is still sorted by time). */
  top?: number;
}

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

export function detectOnsets(samples: Float32Array, sampleRate: number, opts: OnsetOptions = {}): Onset[] {
  const size = 1024;
  const hop = 256;
  const minGap = opts.minGap ?? 0.25;
  const bins = size / 2;
  const win = new Float64Array(size).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  const flux: number[] = [];
  for (let start = 0; start + size <= samples.length; start += hop) {
    for (let i = 0; i < size; i++) {
      re[i] = samples[start + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    let f = 0;
    for (let k = 1; k < bins; k++) {
      cur[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
      const d = cur[k] - prev[k];
      if (d > 0) f += d;
    }
    flux.push(f);
    [prev, cur] = [cur, prev];
  }
  if (flux.length < 3) return [];
  flux[0] = 0; // first frame compares against silence

  const fps = sampleRate / hop;
  const half = Math.max(1, Math.round(0.15 * fps));
  const gap = Math.max(1, Math.round(minGap * fps));
  const candidates: { i: number; v: number }[] = [];
  for (let i = 0; i < flux.length; i++) {
    let sum = 0;
    let cnt = 0;
    let isMax = true;
    for (let j = Math.max(0, i - half); j <= Math.min(flux.length - 1, i + half); j++) {
      sum += flux[j];
      cnt++;
      if (flux[j] > flux[i]) isMax = false;
    }
    const v = flux[i] - sum / cnt;
    if (isMax && v > 0) candidates.push({ i, v });
  }
  candidates.sort((a, b) => b.v - a.v);
  const picked: { i: number; v: number }[] = [];
  for (const c of candidates) if (picked.every((p) => Math.abs(p.i - c.i) >= gap)) picked.push(c);
  const max = picked[0]?.v ?? 1;
  // Ignore noise-floor wiggles.
  let kept = picked.filter((p) => p.v >= 0.1 * max);
  if (opts.top) kept = kept.slice(0, opts.top);
  return kept
    .map((p) => ({ time: (p.i * hop + size / 2) / sampleRate, strength: p.v / max }))
    .sort((a, b) => a.time - b.time);
}
