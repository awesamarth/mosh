#!/usr/bin/env node

// src/cli.ts
import { parseArgs } from "node:util";

// src/node/ffmpeg.ts
import { spawn } from "node:child_process";

// src/core/encoding.ts
var COMMON_RATES = [
  { num: 24000, den: 1001 },
  { num: 24, den: 1 },
  { num: 25, den: 1 },
  { num: 30000, den: 1001 },
  { num: 30, den: 1 },
  { num: 48, den: 1 },
  { num: 50, den: 1 },
  { num: 60000, den: 1001 },
  { num: 60, den: 1 }
];
function parseRate(s) {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(?:\/\s*(\d+(?:\.\d+)?))?\s*$/.exec(s);
  if (!m)
    return null;
  const num = Number(m[1]);
  const den = m[2] ? Number(m[2]) : 1;
  if (!num || !den)
    return null;
  if (Number.isInteger(num) && Number.isInteger(den))
    return { num, den };
  const v = num / den;
  return snapRate({ num: Math.round(v * 1000), den: 1000 });
}
function snapRate(r) {
  const v = r.num / r.den;
  for (const c of COMMON_RATES)
    if (Math.abs(c.num / c.den - v) / v < 0.005)
      return c;
  return r;
}
var rateStr = (r) => r.den === 1 ? `${r.num}` : `${r.num}/${r.den}`;
var timeToFrame = (t, r) => Math.round(t * r.num / r.den);
var frameToTime = (f, r) => f * r.den / r.num;
function normalizeFilter(w, h, fps, fit) {
  const scale = fit === "cover" ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}` : fit === "contain" ? `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black` : `scale=${w}:${h}`;
  return `setpts=PTS-STARTPTS,fps=${rateStr(fps)},${scale},setsar=1,format=yuv420p`;
}
function healMaskFilter(windows, w, h, fps, duration, style, seed = 0) {
  const bw = Math.ceil(w / 16);
  const bh = Math.ceil(h / 16);
  const p = windows.map(({ start, end }) => `between(T,${start.toFixed(6)},${end.toFixed(6)})*(T-${start.toFixed(6)})/${(end - start).toFixed(6)}`).join("+");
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
    "format=yuv420p"
  ].join(",");
}
function moshEncodeArgs(quality, keyframes, fps) {
  const args = [
    "-c:v",
    "mpeg4",
    "-q:v",
    String(quality),
    "-g",
    "1000000",
    "-bf",
    "0",
    "-sc_threshold",
    "2147483647",
    "-strict",
    "experimental",
    "-mbd",
    "rd",
    "-flags",
    "+mv4"
  ];
  const times = [...new Set(keyframes)].filter((f) => f > 0).sort((a, b) => a - b).map((f) => Math.max(0, frameToTime(f - 0.5, fps)).toFixed(6));
  if (times.length)
    args.push("-force_key_frames", times.join(","));
  return args;
}

// src/node/ffmpeg.ts
var FFMPEG = process.env.MOSH_FFMPEG || "ffmpeg";
var FFPROBE = process.env.MOSH_FFPROBE || "ffprobe";
function run(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return reject(e);
    }
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", (e) => reject(e.code === "ENOENT" ? new Error(`${bin} not found. Install ffmpeg (brew install ffmpeg / apt install ffmpeg) or set MOSH_FFMPEG.`) : e));
    child.on("close", (code) => {
      const res = { code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
      if (res.code !== 0 && !opts.allowFail) {
        const tail = res.stderr.trim().split(`
`).slice(-8).join(`
`);
        reject(new Error(`${bin} failed (exit ${res.code})
  ${bin} ${args.map(q).join(" ")}
${tail}`));
      } else
        resolve(res);
    });
  });
}
var q = (s) => /^[\w./:=,+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
var ffmpeg = (args, opts) => run(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args], opts);
async function probe(path) {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]);
  const j = JSON.parse(stdout.toString("utf8"));
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  let rotation = 0;
  if (v) {
    const sd = (v.side_data_list ?? []).find((d) => d.rotation !== undefined);
    rotation = Number(sd?.rotation ?? v.tags?.rotate ?? 0);
    rotation = (Math.round(rotation / 90) * 90 % 360 + 360) % 360;
  }
  const w = Number(v?.width ?? 0);
  const h = Number(v?.height ?? 0);
  const swap = rotation === 90 || rotation === 270;
  let fps = parseRate(v?.avg_frame_rate ?? "") ?? parseRate(v?.r_frame_rate ?? "") ?? { num: 30, den: 1 };
  fps = snapRate(fps);
  const duration = Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0);
  return {
    path,
    width: w,
    height: h,
    displayWidth: swap ? h : w,
    displayHeight: swap ? w : h,
    rotation,
    fps,
    duration,
    hasVideo: !!v,
    hasAudio: !!a,
    videoCodec: v?.codec_name,
    audioCodec: a?.codec_name
  };
}
var encoderCache = null;
async function hasEncoder(name) {
  if (!encoderCache) {
    const { stdout } = await run(FFMPEG, ["-hide_banner", "-encoders"]);
    encoderCache = new Set(stdout.toString().split(`
`).map((l) => l.trim().split(/\s+/)[1]).filter(Boolean));
  }
  return encoderCache.has(name);
}
async function decodeAudioMono(path, sampleRate = 22050) {
  const { stdout } = await ffmpeg(["-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-"]);
  const copy = new Uint8Array(stdout.byteLength);
  copy.set(stdout);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

// src/node/pipeline.ts
import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, dirname, resolve } from "node:path";

// src/core/m4v.ts
var VOP_TYPES = ["I", "P", "B", "S"];
var VOP_START = 182;
function findStartCodes(buf) {
  const out = [];
  const n = buf.length;
  for (let i = 0;i + 2 < n; i++) {
    const c = buf[i + 2];
    if (c > 1) {
      i += 2;
      continue;
    }
    if (c === 1 && buf[i + 1] === 0 && buf[i] === 0) {
      out.push(i);
      i += 2;
    }
  }
  return out;
}
function parseM4V(buf) {
  const starts = findStartCodes(buf);
  if (starts.length === 0)
    throw new Error("not an MPEG-4 Part 2 elementary stream (no start codes)");
  const frames = [];
  let pending = 0;
  for (let k = 0;k < starts.length; k++) {
    const s = starts[k];
    if (buf[s + 3] !== VOP_START)
      continue;
    if (s + 4 >= buf.length)
      throw new Error(`truncated VOP at byte ${s}`);
    const e = k + 1 < starts.length ? starts[k + 1] : buf.length;
    frames.push({
      type: VOP_TYPES[buf[s + 4] >> 6],
      prefix: buf.subarray(pending, s),
      vop: buf.subarray(s, e)
    });
    pending = e;
  }
  if (frames.length === 0)
    throw new Error("stream contains no frames (VOPs)");
  return { frames, trailer: buf.subarray(pending) };
}
function serializeM4V(stream, sequence) {
  if (sequence[0] !== 0)
    throw new Error("slot 0 must hold the first frame (it carries the stream headers)");
  const parts = [];
  let size = 0;
  const push = (p) => {
    if (p.length) {
      parts.push(p);
      size += p.length;
    }
  };
  for (let slot = 0;slot < sequence.length; slot++) {
    const src = sequence[slot];
    const f = stream.frames[src];
    if (!f)
      throw new Error(`sequence slot ${slot} points at missing frame ${src}`);
    if (src === slot)
      push(f.prefix);
    push(f.vop);
  }
  push(stream.trailer);
  const out = new Uint8Array(size);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
function concatStreams(streams) {
  const frames = [];
  const offsets = [];
  for (const s of streams) {
    offsets.push(frames.length);
    frames.push(...s.frames);
  }
  return { stream: { frames, trailer: streams.at(-1)?.trailer ?? new Uint8Array }, offsets };
}
// src/core/plan.ts
function buildSequence(types, plan) {
  const n = types.length;
  const seq = Array.from({ length: n }, (_, i) => i);
  const warnings = [];
  const melted = [];
  for (const t of types)
    if (t === "B")
      throw new Error("stream has B-frames; encode with -bf 0");
  const findP = (from, step) => {
    for (let j = from;j > 0 && j < n; j += step)
      if (types[j] === "P" || types[j] === "S")
        return j;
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
    let rep = findP(k - 1, -1);
    if (rep < 0)
      rep = findP(k + 1, 1);
    if (rep < 0) {
      warnings.push(`melt: no P-frame near ${k}, skipped`);
      continue;
    }
    seq[k] = rep;
    melted.push(k);
  }
  const blooms = [];
  for (const b of [...plan.bloom].sort((a, b2) => a.frame - b2.frame)) {
    if (b.length <= 0)
      continue;
    let src = b.frame;
    if (src < 1)
      src = 1;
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
    for (let s = src + 1;s <= to; s++)
      seq[s] = srcSeq;
    if (to > src)
      blooms.push({ source: srcSeq, from: src + 1, to });
  }
  return { sequence: seq, melted, blooms, warnings };
}
// src/core/onsets.ts
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0;i < n; i++) {
    let bit = n >> 1;
    for (;j & bit; bit >>= 1)
      j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2;len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0;i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0;k < len / 2; k++) {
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
function detectOnsets(samples, sampleRate, opts = {}) {
  const size = 1024;
  const hop = 256;
  const minGap = opts.minGap ?? 0.25;
  const bins = size / 2;
  const win = new Float64Array(size).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / size));
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  let prev = new Float64Array(bins);
  let cur = new Float64Array(bins);
  const flux = [];
  for (let start = 0;start + size <= samples.length; start += hop) {
    for (let i = 0;i < size; i++) {
      re[i] = samples[start + i] * win[i];
      im[i] = 0;
    }
    fft(re, im);
    let f = 0;
    for (let k = 1;k < bins; k++) {
      cur[k] = Math.log1p(100 * Math.hypot(re[k], im[k]));
      const d = cur[k] - prev[k];
      if (d > 0)
        f += d;
    }
    flux.push(f);
    [prev, cur] = [cur, prev];
  }
  if (flux.length < 3)
    return [];
  flux[0] = 0;
  const fps = sampleRate / hop;
  const half = Math.max(1, Math.round(0.15 * fps));
  const gap = Math.max(1, Math.round(minGap * fps));
  const candidates = [];
  for (let i = 0;i < flux.length; i++) {
    let sum = 0;
    let cnt = 0;
    let isMax = true;
    for (let j = Math.max(0, i - half);j <= Math.min(flux.length - 1, i + half); j++) {
      sum += flux[j];
      cnt++;
      if (flux[j] > flux[i])
        isMax = false;
    }
    const v = flux[i] - sum / cnt;
    if (isMax && v > 0)
      candidates.push({ i, v });
  }
  candidates.sort((a, b) => b.v - a.v);
  const picked = [];
  for (const c of candidates)
    if (picked.every((p) => Math.abs(p.i - c.i) >= gap))
      picked.push(c);
  const max = picked[0]?.v ?? 1;
  let kept = picked.filter((p) => p.v >= 0.1 * max);
  if (opts.top)
    kept = kept.slice(0, opts.top);
  return kept.map((p) => ({ time: (p.i * hop + size / 2) / sampleRate, strength: p.v / max })).sort((a, b) => a.time - b.time);
}
// src/node/pipeline.ts
var AUDIO_RATE = 48000;
async function detectCuts(path, fps, threshold = 10) {
  const { stderr } = await ffmpeg([
    "-i",
    path,
    "-map",
    "0:v:0",
    "-an",
    "-sn",
    "-dn",
    "-vf",
    `setpts=PTS-STARTPTS,fps=${rateStr(fps)},scale=320:-2,scdet=threshold=${threshold}`,
    "-f",
    "null",
    "-"
  ]);
  const cuts = [];
  for (const m of stderr.matchAll(/lavfi\.scd\.score:\s*([\d.]+),\s*lavfi\.scd\.time:\s*([\d.]+)/g)) {
    const frame = timeToFrame(Number(m[2]), fps);
    if (frame <= 0)
      continue;
    if (cuts.length && frame - cuts[cuts.length - 1].frame < 3)
      continue;
    cuts.push({ frame, score: Number(m[1]) });
  }
  return cuts;
}
var even = (n) => Math.max(2, Math.round(n / 2) * 2);
async function render(o) {
  const log = o.log ?? (() => {});
  if (!o.inputs.length)
    throw new Error("no input clips");
  const warnings = [];
  const quality = Math.min(31, Math.max(1, Math.round(o.quality ?? 3)));
  const fit = o.fit ?? "cover";
  const threshold = o.threshold ?? 10;
  const cutsMode = o.cuts ?? (o.inputs.length === 1 ? "auto" : "none");
  if (Array.isArray(cutsMode) && o.inputs.length > 1)
    throw new Error("explicit --cuts times only work with a single input; with several clips the boundaries are the cuts");
  const infos = [];
  for (const p of o.inputs) {
    const info = await probe(p);
    if (!info.hasVideo)
      throw new Error(`${p} has no video stream`);
    infos.push(info);
  }
  const first = infos[0];
  const fps = o.fps ?? first.fps;
  let W = o.width;
  let H = o.height;
  if (!W && !H) {
    W = first.displayWidth;
    H = first.displayHeight;
  } else if (W && !H)
    H = W * first.displayHeight / first.displayWidth;
  else if (H && !W)
    W = H * first.displayWidth / first.displayHeight;
  W = even(W);
  H = even(H);
  const norm = normalizeFilter(W, H, fps, fit);
  const work = o.workDir ? resolve(o.workDir) : await mkdtemp(join(tmpdir(), "mosh-"));
  await mkdir(work, { recursive: true });
  try {
    const local = infos.map(() => []);
    if (Array.isArray(cutsMode)) {
      local[0] = [...new Set(cutsMode.map((t) => timeToFrame(t, fps)))].filter((f) => f > 0).sort((a, b) => a - b).map((frame) => ({ frame, kind: "manual" }));
    } else if (cutsMode === "auto") {
      for (let i = 0;i < infos.length; i++) {
        log(`detecting cuts in ${infos[i].path}`);
        local[i] = (await detectCuts(infos[i].path, fps, threshold)).map((c) => ({ frame: c.frame, kind: "detected" }));
      }
    }
    const order = [];
    for (let i = 0;i < infos.length; i++) {
      if (i > 0)
        order.push({ clip: i, local: 0, kind: "boundary" });
      for (const c of local[i])
        order.push({ clip: i, local: c.frame, kind: c.kind });
    }
    const meltSet = new Set;
    if (o.melt === undefined || o.melt === "all")
      order.forEach((_, i) => meltSet.add(i + 1));
    else if (Array.isArray(o.melt))
      for (const n of o.melt) {
        if (n >= 1 && n <= order.length)
          meltSet.add(n);
        else
          warnings.push(`--melt ${n}: there are only ${order.length} cuts`);
      }
    const healFrames = o.heal !== undefined && o.heal > 0 ? Math.max(1, timeToFrame(o.heal, fps)) : 0;
    const healLocal = order.map((c, idx) => {
      if (!healFrames || !meltSet.has(idx + 1))
        return;
      const next = order[idx + 1];
      const h = c.local + healFrames;
      if (next && next.clip === c.clip && h >= next.local)
        return;
      return h;
    });
    const streams = [];
    for (let i = 0;i < infos.length; i++) {
      const keys = order.flatMap((c, idx) => c.clip === i ? [c.local, healLocal[idx] ?? 0] : []).filter((f) => f > 0);
      const seg = join(work, `seg${i}.m4v`);
      log(`encoding clip ${i + 1}/${infos.length}: ${infos[i].path}`);
      await ffmpeg(["-i", infos[i].path, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", norm, ...moshEncodeArgs(quality, keys, fps), "-f", "m4v", seg]);
      streams.push(parseM4V(new Uint8Array(await readFile(seg))));
    }
    const { stream, offsets } = concatStreams(streams);
    const types = stream.frames.map((f) => f.type);
    const total = types.length;
    const nearestI = (g) => {
      for (const d of [0, 1, -1, 2, -2])
        if (types[g + d] === "I" && g + d > 0)
          return g + d;
      return -1;
    };
    const cuts = order.map((c, idx) => {
      const g = offsets[c.clip] + c.local;
      const frame = nearestI(g);
      if (frame < 0)
        warnings.push(`cut ${idx + 1}: no keyframe found near frame ${g}`);
      const h = healLocal[idx];
      return {
        n: idx + 1,
        frame: frame < 0 ? g : frame,
        time: frameToTime(frame < 0 ? g : frame, fps),
        kind: c.kind,
        clip: c.clip,
        melted: meltSet.has(idx + 1) && frame >= 0,
        healFrame: h !== undefined && offsets[c.clip] + h < (offsets[c.clip + 1] ?? total) ? offsets[c.clip] + h : undefined
      };
    });
    const expected = new Set([0, ...cuts.map((c) => c.frame), ...cuts.flatMap((c) => c.healFrame ? [nearestI(c.healFrame)] : [])]);
    const stray = types.flatMap((t, i) => t === "I" && !expected.has(i) ? [i] : []);
    if (stray.length)
      warnings.push(`unexpected keyframes at frames ${stray.join(", ")} (they will clean up the picture there)`);
    const bloomOps = [];
    for (const b of o.blooms ?? []) {
      let frame;
      if (typeof b.at === "number")
        frame = timeToFrame(b.at, fps);
      else {
        const cut = cuts[b.at.cut - 1];
        if (!cut) {
          warnings.push(`bloom at cut ${b.at.cut}: there are only ${cuts.length} cuts`);
          continue;
        }
        frame = cut.frame + timeToFrame(b.at.offset ?? 0, fps);
      }
      if (frame >= total) {
        warnings.push(`bloom at frame ${frame} is past the end (${total} frames)`);
        continue;
      }
      bloomOps.push({ frame, length: b.length });
    }
    const plan2 = buildSequence(types, { melt: cuts.filter((c) => c.melted).map((c) => c.frame), bloom: bloomOps });
    warnings.push(...plan2.warnings);
    const moshed = join(work, "moshed.m4v");
    await writeFile(moshed, serializeM4V(stream, plan2.sequence));
    log(`moshed: ${plan2.melted.length} melt(s), ${plan2.blooms.length} bloom(s), ${total} frames`);
    const samplesAt = (f) => Math.round(f * AUDIO_RATE * fps.den / fps.num);
    let audioPath;
    if (!o.mute) {
      const totalBytes = samplesAt(total) * 4;
      let pcm;
      if (o.audio) {
        pcm = fitPcm(await decodePcm(o.audio, o.audioStart ?? 0), totalBytes);
      } else if (infos.some((i) => i.hasAudio)) {
        const parts = [];
        for (let i = 0;i < infos.length; i++) {
          const bytes = (samplesAt(offsets[i + 1] ?? total) - samplesAt(offsets[i])) * 4;
          parts.push(fitPcm(infos[i].hasAudio ? await decodePcm(infos[i].path, 0) : Buffer.alloc(0), bytes));
        }
        pcm = Buffer.concat(parts);
      }
      if (pcm) {
        audioPath = join(work, "audio.pcm");
        await writeFile(audioPath, pcm);
      }
    }
    const audioIn = audioPath ? ["-f", "s16le", "-ar", String(AUDIO_RATE), "-ac", "2", "-i", audioPath] : [];
    const audioMap = audioPath ? ["-map", "1:a:0"] : [];
    const videoIn = ["-f", "m4v", "-framerate", rateStr(fps), "-i", moshed];
    const healStyle = o.healStyle ?? "blocks";
    const windows = cuts.filter((c) => c.melted && c.healFrame !== undefined).map((c) => ({ start: frameToTime(c.frame, fps), end: frameToTime(c.healFrame, fps) }));
    let clean;
    if (healStyle !== "cut" && windows.length) {
      clean = join(work, "clean.m4v");
      await writeFile(clean, serializeM4V(stream, stream.frames.map((_, i) => i)));
    }
    const tsExpr = `N*${fps.den}/(${fps.num}*TB)`;
    const decodeTs = ["-vf", `setpts=${tsExpr}`, "-fps_mode", "passthrough"];
    const copyTs = ["-c:v", "copy", "-bsf:v", `setts=ts=${tsExpr}`, "-time_base:v", `${fps.den}/${fps.num}`];
    await mkdir(dirname(resolve(o.output)), { recursive: true });
    const ext = extname(o.output).toLowerCase();
    if (ext === ".avi") {
      await ffmpeg([...videoIn, ...audioIn, "-map", "0:v:0", ...audioMap, ...copyTs, "-c:a", "pcm_s16le", o.output]);
    } else {
      const codec = o.codec ?? (ext === ".mov" ? "prores" : "h264");
      if (codec === "prores" && ext !== ".mov" && ext !== ".mkv")
        throw new Error("ProRes needs a .mov (or .mkv) output");
      log(`exporting ${o.output} (${codec})`);
      const codecArgs = await exportArgs(codec, ext);
      if (clean) {
        const ts = `setpts=${tsExpr}`;
        const graph = [
          `[0:v]${ts}[m]`,
          `[${audioPath ? 2 : 1}:v]${ts}[c]`,
          `${healMaskFilter(windows, W, H, fps, frameToTime(total, fps), healStyle)},${ts}[k]`,
          `[m][c][k]maskedmerge[v]`
        ].join(";");
        await ffmpeg([
          ...videoIn,
          ...audioIn,
          "-f",
          "m4v",
          "-framerate",
          rateStr(fps),
          "-i",
          clean,
          "-filter_complex",
          graph,
          "-map",
          "[v]",
          ...audioMap,
          "-fps_mode",
          "passthrough",
          ...codecArgs,
          o.output
        ]);
      } else {
        await ffmpeg([...videoIn, ...audioIn, "-map", "0:v:0", ...audioMap, ...decodeTs, ...codecArgs, o.output]);
      }
    }
    if (o.raw)
      await ffmpeg([...videoIn, ...audioIn, "-map", "0:v:0", ...audioMap, ...copyTs, "-c:a", "pcm_s16le", o.raw]);
    const got = await countFrames(o.output);
    if (got !== undefined && got !== total)
      warnings.push(`output has ${got} frames, expected ${total}`);
    return {
      output: o.output,
      raw: o.raw,
      width: W,
      height: H,
      fps: rateStr(fps),
      frames: total,
      duration: frameToTime(total, fps),
      cuts,
      blooms: plan2.blooms.map((b) => ({
        ...b,
        time: frameToTime(b.from - 1, fps),
        seconds: frameToTime(b.to - b.from + 1, fps)
      })),
      warnings,
      workDir: o.keepWork ? work : undefined
    };
  } finally {
    if (!o.keepWork && !o.workDir)
      await rm(work, { recursive: true, force: true });
  }
}
async function countFrames(path) {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path], { allowFail: true });
  const n = parseInt(stdout.toString().trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}
async function decodePcm(path, start) {
  const args = start > 0 ? ["-ss", String(start)] : [];
  const { stdout } = await ffmpeg([...args, "-i", path, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(AUDIO_RATE), "-f", "s16le", "-"]);
  return stdout;
}
function fitPcm(pcm, bytes) {
  if (pcm.length === bytes)
    return pcm;
  if (pcm.length > bytes)
    return pcm.subarray(0, bytes);
  return Buffer.concat([pcm, Buffer.alloc(bytes - pcm.length)]);
}
async function exportArgs(codec, ext) {
  const audio = ext === ".mov" || ext === ".mkv" ? ["-c:a", "pcm_s16le"] : ["-c:a", "aac", "-b:a", "320k"];
  const faststart = ext === ".mp4" || ext === ".m4v" ? ["-movflags", "+faststart"] : [];
  if (codec === "prores")
    return ["-c:v", "prores_ks", "-profile:v", "3", "-vendor", "apl0", "-pix_fmt", "yuv422p10le", ...audio];
  if (await hasEncoder("libx264"))
    return ["-c:v", "libx264", "-preset", "medium", "-crf", "14", "-pix_fmt", "yuv420p", ...audio, ...faststart];
  if (await hasEncoder("h264_videotoolbox"))
    return ["-c:v", "h264_videotoolbox", "-b:v", "40M", "-pix_fmt", "yuv420p", ...audio, ...faststart];
  return ["-c:v", "mpeg4", "-q:v", "2", ...audio, ...faststart];
}
async function sheet(video, out, o = {}) {
  const info = await probe(video);
  const start = Math.max(0, o.start ?? 0);
  const duration = Math.max(0.05, o.duration ?? Math.max(0.05, info.duration - start));
  const count = Math.max(1, Math.round(o.count ?? 24));
  const cols = Math.max(1, Math.round(o.cols ?? Math.min(6, count)));
  const rows = Math.ceil(count / cols);
  const width = even(o.width ?? 320);
  const rate = `${count}/${duration.toFixed(6)}`;
  const times = Array.from({ length: count }, (_, i) => +(start + i * duration / count).toFixed(3));
  const fr = info.fps;
  const label = `drawtext=text='%{pts\\:hms}  f%{eif\\:round(t*${fr.num}/${fr.den})\\:d}':x=6:y=6:fontsize=${Math.max(10, Math.round(width / 22))}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=3`;
  const base = (withLabel) => [
    "-ss",
    String(start),
    "-copyts",
    "-t",
    String(duration),
    "-i",
    video,
    "-map",
    "0:v:0",
    "-vf",
    [`fps=${rate}:start_time=${start}`, `scale=${width}:-2`, ...withLabel ? [label] : [], `tile=${cols}x${rows}:padding=2:color=black`].join(","),
    "-frames:v",
    "1",
    "-update",
    "1",
    out
  ];
  await mkdir(dirname(resolve(out)), { recursive: true });
  let labels = o.labels !== false;
  if (labels) {
    const r = await ffmpeg(base(true), { allowFail: true });
    if (r.code !== 0)
      labels = false;
  }
  if (!labels)
    await ffmpeg(base(false));
  await stat(out);
  return { out, times, labels };
}

// src/cli.ts
var VERSION = "0.1.0";
var HELP = `mosh ${VERSION}: real datamoshing (breaks the actual video compression) with ffmpeg

USAGE
  mosh render <clip> [clip...] -o out.mov [options]   mosh clips together / mosh the cuts in an edit
  mosh cuts   <clip> [clip...] [--threshold 10]        list cuts with their numbers and times
  mosh sheet  <video> -o sheet.png [--start s --duration s --count 24 --cols 6 --width 320]
  mosh onsets <audio|video> [--top 12 --min-gap 0.25]  strongest hits in the music (times to melt/bloom on)
  mosh info   <video>                                   size, fps, duration, audio

RENDER OPTIONS
  -o, --output <file>    .mov = ProRes 422 HQ (edit-ready), .mp4 = H.264, .avi = the raw broken MPEG-4 file
  --cuts <auto|none|t,t> where the cuts are. auto = scene detection (default for 1 clip).
                         Several clips: the joins are always cuts; "auto" also finds cuts inside each clip.
                         Times in seconds, single clip only: --cuts 4.2,9.75
  --melt <all|none|n,n>  which cuts melt, by number from "mosh cuts" (default all)
  --heal <seconds>       give the next shot back this long after each melted cut (default: never; the
                         mosh lasts until the next clean keyframe, which can be the whole shot)
  --heal-style <s>       blocks (default): the clean picture returns macroblock by macroblock
                         fade: crossfade back   cut: hard snap (pure codec, same as the .avi output)
  --bloom <at:frames>    repeat one frame's motion for N frames, so pixels smear and swell. Repeatable.
                         at = seconds (12.5), or a cut: c2 (just after cut 2), c2+0.5 (0.5 s after cut 2)
  -q, --quality <1-31>   MPEG-4 quantiser (default 3). Higher = blockier, crunchier mosh.
  --fps <rate>           working frame rate (default: first clip's, e.g. 24, 30000/1001)
  --width / --height     working size (default: first clip's). Give one to keep aspect.
  --fit <cover|contain|stretch>  how other-sized clips fill the frame (default cover = crop)
  --audio <file>         use this soundtrack instead of the clips' audio
  --audio-start <s>      start the soundtrack this many seconds in
  --mute                 no audio
  --codec <prores|h264>  override the codec chosen from the extension
  --raw <file.avi>       also save the raw broken stream
  --threshold <n>        scene detection sensitivity, 0-100, lower = more cuts (default 10)
  --keep-work            keep intermediate files (path is printed)
  --json                 machine-readable result on stdout

EXAMPLES
  mosh render statue.mp4 angel.mp4 -o melt.mov
  mosh render edit.mp4 --melt 2,4 --heal 2.5 -o out.mov
  mosh render edit.mp4 --heal 3 --heal-style fade -o out.mov
  mosh render a.mp4 b.mp4 --bloom c1+0.2:36 -o bloom.mp4
  mosh render clip.mp4 --cuts none --bloom 3.2:48 -o smear.mp4
  mosh sheet out.mov --start 3 --duration 4 -o check.png

ENV  MOSH_FFMPEG / MOSH_FFPROBE override the ffmpeg / ffprobe binaries.`;
var fail = (msg) => {
  console.error(`mosh: ${msg}`);
  process.exit(1);
};
var num = (v, name) => {
  if (v === undefined)
    return;
  const n = Number(v);
  if (!Number.isFinite(n))
    fail(`${name} expects a number, got "${v}"`);
  return n;
};
var numList = (v, name) => v.split(",").map((s) => s.trim()).filter(Boolean).map((s) => num(s, name));
function parseBloom(spec) {
  const m = /^\s*(?:c(\d+)(?:([+-])([\d.]+))?|([\d.]+))\s*:\s*(\d+)\s*$/i.exec(spec);
  if (!m)
    return fail(`--bloom "${spec}": use seconds:frames (3.5:30) or cutN[+s]:frames (c2:30, c2+0.5:30)`);
  const length = Number(m[5]);
  if (m[1])
    return { at: { cut: Number(m[1]), offset: m[3] ? (m[2] === "-" ? -1 : 1) * Number(m[3]) : 0 }, length };
  return { at: Number(m[4]), length };
}
var fmt = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, "0")}`;
async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help")
    return console.log(HELP);
  if (cmd === "-v" || cmd === "--version")
    return console.log(VERSION);
  if (cmd === "render") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        cuts: { type: "string" },
        melt: { type: "string" },
        heal: { type: "string" },
        "heal-style": { type: "string" },
        bloom: { type: "string", multiple: true },
        quality: { type: "string", short: "q" },
        fps: { type: "string" },
        width: { type: "string" },
        height: { type: "string" },
        fit: { type: "string" },
        audio: { type: "string" },
        "audio-start": { type: "string" },
        mute: { type: "boolean" },
        codec: { type: "string" },
        raw: { type: "string" },
        threshold: { type: "string" },
        "keep-work": { type: "boolean" },
        json: { type: "boolean" }
      }
    });
    if (!positionals.length)
      fail("render needs at least one clip");
    if (!v.output)
      fail("render needs -o <output>");
    const opts = { inputs: positionals, output: v.output };
    if (v.cuts)
      opts.cuts = v.cuts === "auto" || v.cuts === "none" ? v.cuts : numList(v.cuts, "--cuts");
    if (v.melt)
      opts.melt = v.melt === "all" || v.melt === "none" ? v.melt : numList(v.melt, "--melt");
    opts.heal = num(v.heal, "--heal");
    if (v["heal-style"]) {
      if (!["blocks", "fade", "cut"].includes(v["heal-style"]))
        fail("--heal-style must be blocks, fade or cut");
      opts.healStyle = v["heal-style"];
    }
    opts.blooms = (v.bloom ?? []).map(parseBloom);
    opts.quality = num(v.quality, "--quality");
    if (v.fps)
      opts.fps = parseRate(v.fps) ?? fail(`bad --fps "${v.fps}"`);
    opts.width = num(v.width, "--width");
    opts.height = num(v.height, "--height");
    if (v.fit) {
      if (!["cover", "contain", "stretch"].includes(v.fit))
        fail("--fit must be cover, contain or stretch");
      opts.fit = v.fit;
    }
    opts.audio = v.audio;
    opts.audioStart = num(v["audio-start"], "--audio-start");
    opts.mute = v.mute;
    if (v.codec) {
      if (v.codec !== "prores" && v.codec !== "h264")
        fail("--codec must be prores or h264");
      opts.codec = v.codec;
    }
    opts.raw = v.raw;
    opts.threshold = num(v.threshold, "--threshold");
    opts.keepWork = v["keep-work"];
    opts.log = v.json ? undefined : (m) => console.error(`· ${m}`);
    const r = await render(opts);
    if (v.json)
      return console.log(JSON.stringify(r, null, 2));
    console.log(`
✓ ${r.output}  ${r.width}x${r.height} @ ${r.fps} fps, ${r.frames} frames (${fmt(r.duration)})`);
    if (r.raw)
      console.log(`  raw broken stream: ${r.raw}`);
    if (!r.cuts.length)
      console.log("  no cuts");
    for (const c of r.cuts)
      console.log(`  cut ${c.n}  ${fmt(c.time)}  f${c.frame}  ${c.kind.padEnd(8)}  ${c.melted ? "MELT" : "clean"}${c.healFrame !== undefined ? `  heals at ${fmt(frameToTime(c.healFrame, parseRate(r.fps)))}` : ""}`);
    for (const b of r.blooms)
      console.log(`  bloom ${fmt(b.time)}  f${b.from}–f${b.to}  (${b.seconds.toFixed(2)} s)`);
    for (const w of r.warnings)
      console.log(`  ! ${w}`);
    if (opts.heal === undefined && r.cuts.filter((c) => c.melted).length > 1)
      console.log("  tip: without --heal each melt lasts until the next clean keyframe. Try --heal 2");
    if (r.workDir)
      console.log(`  work files: ${r.workDir}`);
    return;
  }
  if (cmd === "cuts") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { threshold: { type: "string" }, json: { type: "boolean" }, fps: { type: "string" }, inside: { type: "boolean" } }
    });
    if (!positionals.length)
      fail("cuts needs a clip");
    const infos = await Promise.all(positionals.map(probe));
    const fps = v.fps ? parseRate(v.fps) ?? fail("bad --fps") : infos[0].fps;
    const threshold = num(v.threshold, "--threshold") ?? 10;
    const detectInside = positionals.length === 1 || !!v.inside;
    const out = [];
    let offset = 0;
    for (let i = 0;i < infos.length; i++) {
      if (i > 0)
        out.push({ n: 0, time: offset, frame: Math.round(offset * fps.num / fps.den), kind: "boundary", clip: i });
      if (detectInside)
        for (const c of await detectCuts(infos[i].path, fps, threshold)) {
          const t = offset + frameToTime(c.frame, fps);
          out.push({ n: 0, time: t, frame: Math.round(t * fps.num / fps.den), kind: "detected", clip: i, score: c.score });
        }
      offset += infos[i].duration;
    }
    out.forEach((c, i) => c.n = i + 1);
    if (v.json)
      return console.log(JSON.stringify({ fps: rateStr(fps), cuts: out }, null, 2));
    if (!out.length)
      return console.log("no cuts found (try --threshold 6, or give times with render --cuts)");
    for (const c of out)
      console.log(`cut ${c.n}  ${fmt(c.time)}  f${c.frame}  ${c.kind}${c.score ? `  score ${c.score.toFixed(1)}` : ""}${infos.length > 1 ? `  (clip ${c.clip + 1})` : ""}`);
    if (infos.length > 1)
      console.log("(times across several clips are estimates; render prints exact ones)");
    return;
  }
  if (cmd === "sheet") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: {
        output: { type: "string", short: "o" },
        start: { type: "string" },
        duration: { type: "string" },
        end: { type: "string" },
        count: { type: "string" },
        cols: { type: "string" },
        width: { type: "string" },
        "no-labels": { type: "boolean" }
      }
    });
    if (positionals.length !== 1)
      fail("sheet needs exactly one video");
    const start = num(v.start, "--start") ?? 0;
    const end = num(v.end, "--end");
    const r = await sheet(positionals[0], v.output ?? "sheet.png", {
      start,
      duration: num(v.duration, "--duration") ?? (end !== undefined ? end - start : undefined),
      count: num(v.count, "--count"),
      cols: num(v.cols, "--cols"),
      width: num(v.width, "--width"),
      labels: !v["no-labels"]
    });
    console.log(`${r.out}  ${r.times.length} frames, left→right, top→bottom${r.labels ? " (each labelled with time and frame number)" : ""}`);
    if (!r.labels)
      console.log(`times: ${r.times.join(", ")}`);
    return;
  }
  if (cmd === "onsets") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { top: { type: "string" }, "min-gap": { type: "string" }, json: { type: "boolean" } }
    });
    if (positionals.length !== 1)
      fail("onsets needs one audio or video file");
    const sr = 22050;
    const samples = await decodeAudioMono(positionals[0], sr);
    const onsets2 = detectOnsets(samples, sr, { top: num(v.top, "--top") ?? 12, minGap: num(v["min-gap"], "--min-gap") ?? 0.25 });
    if (v.json)
      return console.log(JSON.stringify(onsets2, null, 2));
    for (const o of onsets2)
      console.log(`${fmt(o.time)}  ${o.time.toFixed(3)}s  ${"█".repeat(Math.max(1, Math.round(o.strength * 20)))}`);
    return;
  }
  if (cmd === "info") {
    const { values: v, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" } } });
    if (positionals.length !== 1)
      fail("info needs one file");
    const i = await probe(positionals[0]);
    if (v.json)
      return console.log(JSON.stringify({ ...i, fps: rateStr(i.fps) }, null, 2));
    console.log(`${i.path}
  ${i.displayWidth}x${i.displayHeight}${i.rotation ? ` (rotated ${i.rotation}°)` : ""} @ ${rateStr(i.fps)} fps, ${fmt(i.duration)}
  video: ${i.videoCodec ?? "none"}, audio: ${i.audioCodec ?? "none"}`);
    return;
  }
  fail(`unknown command "${cmd}". Run: mosh help`);
}
main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
