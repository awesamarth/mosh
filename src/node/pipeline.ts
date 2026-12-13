import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, extname, dirname, resolve } from "node:path";
import {
  parseM4V,
  serializeM4V,
  concatStreams,
  buildSequence,
  normalizeFilter,
  moshEncodeArgs,
  healMaskFilter,
  type HealStyle,
  rateStr,
  timeToFrame,
  frameToTime,
  type Rational,
  type Fit,
  type M4VStream,
  type BloomOp,
} from "../core";
import { ffmpeg, run, FFPROBE, probe, hasEncoder, type MediaInfo } from "./ffmpeg";

import { measureBlooms } from "./bloom";
import { controlledInput } from "./controls";
import type { ControlPlan } from "../core/controls";

export type Log = (msg: string) => void;
const AUDIO_RATE = 48000;

// ---------- cut detection ----------

/** Scene cuts in a clip as frame indices of the first frame of each new shot (after normalising to `fps`). */
export async function detectCuts(path: string, fps: Rational, threshold = 10): Promise<{ frame: number; score: number }[]> {
  const { stderr } = await ffmpeg([
    "-i", path, "-map", "0:v:0", "-an", "-sn", "-dn",
    "-vf", `setpts=PTS-STARTPTS,fps=${rateStr(fps)},scale=320:-2,scdet=threshold=${threshold}`,
    "-f", "null", "-",
  ]);
  const cuts: { frame: number; score: number }[] = [];
  for (const m of stderr.matchAll(/lavfi\.scd\.score:\s*([\d.]+),\s*lavfi\.scd\.time:\s*([\d.]+)/g)) {
    const frame = timeToFrame(Number(m[2]), fps);
    if (frame <= 0) continue;
    if (cuts.length && frame - cuts[cuts.length - 1].frame < 3) continue; // flashes / double hits
    cuts.push({ frame, score: Number(m[1]) });
  }
  return cuts;
}

// ---------- render ----------

export type BloomAt = number | { cut: number; offset?: number };

export interface RenderOptions {
  inputs: string[];
  controls?: ControlPlan;
  output: string;
  /** Where the cuts are. "auto" = scene detection, number[] = seconds (single input only), "none" = only clip boundaries. */
  cuts?: "auto" | "none" | number[];
  /** Which cuts melt, by number (1 = first cut). Default "all". */
  melt?: "all" | "none" | number[];
  /** Seconds after a melted cut to snap back to a clean picture. Default: never. */
  heal?: number;
  /** How the picture comes back at the end of a heal: blocks (default), fade, or cut (hard keyframe). */
  healStyle?: HealStyle;
  blooms?: { at: BloomAt; length: number }[];
  bloomMode?: "auto" | "exact";
  /** MPEG-4 quantiser 1-31. Lower = cleaner picture, bigger intermediate. */
  quality?: number;
  fps?: Rational;
  width?: number;
  height?: number;
  fit?: Fit;
  /** Replace the soundtrack with this file. */
  audio?: string;
  /** Skip this many seconds into `audio`. */
  audioStart?: number;
  mute?: boolean;
  threshold?: number;
  codec?: "prores" | "h264";
  /** Also write the raw broken MPEG-4 stream as AVI here. */
  raw?: string;
  workDir?: string;
  keepWork?: boolean;
  log?: Log;
}

export interface CutInfo {
  n: number;
  frame: number;
  time: number;
  kind: "boundary" | "detected" | "manual";
  clip: number;
  melted: boolean;
  healFrame?: number;
  /** Next surviving I-frame, not a prediction of visual recovery. */
  resetFrame?: number;
}

export interface RenderResult {
  output: string;
  raw?: string;
  width: number;
  height: number;
  fps: string;
  frames: number;
  duration: number;
  cuts: CutInfo[];
  blooms: { source: number; from: number; to: number; time: number; seconds: number }[];
  warnings: string[];
  workDir?: string;
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export async function render(o: RenderOptions): Promise<RenderResult> {
  const log: Log = o.log ?? (() => {});
  if (!o.inputs.length) throw new Error("no input clips");
  if (o.controls && extname(o.output).toLowerCase() === ".avi")
    throw Error("Decoder controls require a decoded export (.mov or .mp4); raw AVI cannot carry them");
  const warnings: string[] = [];
  if (o.controls && o.raw) warnings.push("--raw contains the broken bitstream before decoder controls");
  const quality = Math.min(31, Math.max(1, Math.round(o.quality ?? 3)));
  const fit = o.fit ?? "cover";
  const threshold = o.threshold ?? 10;
  const cutsMode = o.cuts ?? (o.inputs.length === 1 ? "auto" : "none");
  if (Array.isArray(cutsMode) && o.inputs.length > 1)
    throw new Error("explicit --cuts times only work with a single input; with several clips the boundaries are the cuts");

  const infos: MediaInfo[] = [];
  for (const p of o.inputs) {
    const info = await probe(p);
    if (!info.hasVideo) throw new Error(`${p} has no video stream`);
    infos.push(info);
  }
  const first = infos[0];
  const fps = o.fps ?? first.fps;
  let W = o.width;
  let H = o.height;
  if (!W && !H) {
    W = first.displayWidth;
    H = first.displayHeight;
  } else if (W && !H) H = (W * first.displayHeight) / first.displayWidth;
  else if (H && !W) W = (H * first.displayWidth) / first.displayHeight;
  W = even(W!);
  H = even(H!);
  const norm = normalizeFilter(W, H, fps, fit);

  const work = o.workDir ? resolve(o.workDir) : await mkdtemp(join(tmpdir(), "mosh-"));
  await mkdir(work, { recursive: true });

  try {
    // 1. Cuts, in clip-local frames.
    const local: { frame: number; kind: CutInfo["kind"] }[][] = infos.map(() => []);
    if (Array.isArray(cutsMode)) {
      local[0] = [...new Set(cutsMode.map((t) => timeToFrame(t, fps)))]
        .filter((f) => f > 0)
        .sort((a, b) => a - b)
        .map((frame) => ({ frame, kind: "manual" as const }));
    } else if (cutsMode === "auto") {
      for (let i = 0; i < infos.length; i++) {
        log(`detecting cuts in ${infos[i].path}`);
        local[i] = (await detectCuts(infos[i].path, fps, threshold)).map((c) => ({ frame: c.frame, kind: "detected" as const }));
      }
    }

    // 2. Number every cut in timeline order and decide which ones melt.
    const order: { clip: number; local: number; kind: CutInfo["kind"] }[] = [];
    for (let i = 0; i < infos.length; i++) {
      if (i > 0) order.push({ clip: i, local: 0, kind: "boundary" });
      for (const c of local[i]) order.push({ clip: i, local: c.frame, kind: c.kind });
    }
    const meltSet = new Set<number>();
    if (o.melt === undefined || o.melt === "all") order.forEach((_, i) => meltSet.add(i + 1));
    else if (Array.isArray(o.melt))
      for (const n of o.melt) {
        if (n >= 1 && n <= order.length) meltSet.add(n);
        else warnings.push(`--melt ${n}: there are only ${order.length} cuts`);
      }

    // 3. Keyframes per clip: every cut (clean ones stay clean) plus heal points after melted cuts.
    const healFrames = o.heal !== undefined && o.heal > 0 ? Math.max(1, timeToFrame(o.heal, fps)) : 0;
    const healLocal: (number | undefined)[] = order.map((c, idx) => {
      if (!healFrames || !meltSet.has(idx + 1)) return undefined;
      const next = order[idx + 1];
      const h = c.local + healFrames;
      if (next && next.clip === c.clip && h >= next.local) return undefined; // next cut comes first
      return h;
    });

    // 4. Encode every clip to a moshable MPEG-4 stream.
    const streams: M4VStream[] = [];
    for (let i = 0; i < infos.length; i++) {
      const keys = order.flatMap((c, idx) => (c.clip === i ? [c.local, healLocal[idx] ?? 0] : [])).filter((f) => f > 0);
      const seg = join(work, `seg${i}.m4v`);
      log(`encoding clip ${i + 1}/${infos.length}: ${infos[i].path}`);
      await ffmpeg(["-i", infos[i].path, "-map", "0:v:0", "-an", "-sn", "-dn", "-vf", norm, ...moshEncodeArgs(quality, keys, fps), "-f", "m4v", seg]);
      streams.push(parseM4V(new Uint8Array(await readFile(seg))));
    }
    const { stream, offsets } = concatStreams(streams);
    const types = stream.frames.map((f) => f.type);
    const total = types.length;

    // 5. Resolve cuts to global frames; tolerate a keyframe landing a frame off.
    const nearestI = (g: number) => {
      for (const d of [0, 1, -1, 2, -2]) if (types[g + d] === "I" && g + d > 0) return g + d;
      return -1;
    };
    const cuts: CutInfo[] = order.map((c, idx) => {
      const g = offsets[c.clip] + c.local;
      const frame = nearestI(g);
      if (frame < 0) warnings.push(`cut ${idx + 1}: no keyframe found near frame ${g}`);
      const h = healLocal[idx];
      return {
        n: idx + 1,
        frame: frame < 0 ? g : frame,
        time: frameToTime(frame < 0 ? g : frame, fps),
        kind: c.kind,
        clip: c.clip,
        melted: meltSet.has(idx + 1) && frame >= 0,
        healFrame: h !== undefined && offsets[c.clip] + h < (offsets[c.clip + 1] ?? total) ? offsets[c.clip] + h : undefined,
      };
    });
    const expected = new Set([0, ...cuts.map((c) => c.frame), ...cuts.flatMap((c) => (c.healFrame ? [nearestI(c.healFrame)] : []))]);
    const stray = types.flatMap((t, i) => (t === "I" && !expected.has(i) ? [i] : []));
    if (stray.length) warnings.push(`unexpected keyframes at frames ${stray.join(", ")} (they will clean up the picture there)`);

    // 6. Blooms.
    const bloomOps: BloomOp[] = [];
    for (const b of o.blooms ?? []) {
      let frame: number;
      if (typeof b.at === "number") frame = timeToFrame(b.at, fps);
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

    // 7. Break it.
    let motion: Map<number, number> | undefined;
    if (bloomOps.length && o.bloomMode !== "exact") {
      log("checking bloom frames for motion");
      motion = await measureBlooms(work, stream, fps, bloomOps);
    }
    const plan = buildSequence(types, { melt: cuts.filter((c) => c.melted).map((c) => c.frame), bloom: bloomOps, motion });
    warnings.push(...plan.warnings);
    // A bloom can overwrite even a planned clean keyframe.
    let nextI: number | undefined;
    let cursor = total;
    for (const cut of [...cuts].reverse()) {
      if (!cut.melted) continue;
      while (cursor > cut.frame + 1) {
        cursor--;
        if (types[plan.sequence[cursor]] === "I") nextI = cursor;
      }
      cut.resetFrame = nextI;
    }
    const moshed = join(work, "moshed.m4v");
    await writeFile(moshed, serializeM4V(stream, plan.sequence));
    log(`moshed: ${plan.melted.length} melt(s), ${plan.blooms.length} bloom(s), ${total} frames`);

    // 8. Audio, padded/trimmed to the exact video length.
    const samplesAt = (f: number) => Math.round((f * AUDIO_RATE * fps.den) / fps.num);
    let audioPath: string | undefined;
    if (!o.mute) {
      const totalBytes = samplesAt(total) * 4;
      let pcm: Buffer | undefined;
      if (o.audio) {
        pcm = fitPcm(await decodePcm(o.audio, o.audioStart ?? 0), totalBytes);
      } else if (infos.some((i) => i.hasAudio)) {
        const parts: Buffer[] = [];
        for (let i = 0; i < infos.length; i++) {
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
    const bitstream = ["-f", "m4v", "-framerate", rateStr(fps), "-i", moshed];
    if (o.controls) log("applying MPEG-4 vector and residual controls");
    const videoIn = o.controls
      ? await controlledInput(o.controls, stream, plan.sequence, cuts, W, H, fps, work, moshed)
      : bitstream;

    // Gradual heals composite the moshed stream over a clean decode of the same frames.
    const healStyle = o.healStyle ?? "blocks";
    const windows = cuts
      .filter((c) => c.melted && c.healFrame !== undefined)
      .map((c) => ({ start: frameToTime(c.frame, fps), end: frameToTime(c.healFrame!, fps) }));
    let clean: string | undefined;
    if (healStyle !== "cut" && windows.length) {
      clean = join(work, "clean.m4v");
      await writeFile(clean, serializeM4V(stream, stream.frames.map((_, i) => i)));
    }
    // The raw m4v demuxer produces unusable timestamps; rebuild them from the frame index.
    const tsExpr = `N*${fps.den}/(${fps.num}*TB)`;
    const decodeTs = ["-vf", `setpts=${tsExpr}`, "-fps_mode", "passthrough"];
    const copyTs = ["-c:v", "copy", "-bsf:v", `setts=ts=${tsExpr}`, "-time_base:v", `${fps.den}/${fps.num}`];

    // 9. Export.
    await mkdir(dirname(resolve(o.output)), { recursive: true });
    const ext = extname(o.output).toLowerCase();
    if (ext === ".avi") {
      await ffmpeg([...videoIn, ...audioIn, "-map", "0:v:0", ...audioMap, ...copyTs, "-c:a", "pcm_s16le", o.output]);
    } else {
      const codec = o.codec ?? (ext === ".mov" ? "prores" : "h264");
      if (codec === "prores" && ext !== ".mov" && ext !== ".mkv") throw new Error("ProRes needs a .mov (or .mkv) output");
      log(`exporting ${o.output} (${codec})`);
      const codecArgs = await exportArgs(codec, ext);
      if (clean) {
        const ts = `setpts=${tsExpr}`;
        const graph = [
          `[0:v]${ts}[m]`,
          `[${audioPath ? 2 : 1}:v]${ts}[c]`,
          `${healMaskFilter(windows, W, H, fps, frameToTime(total, fps), healStyle as "blocks" | "fade")},${ts}[k]`,
          `[m][c][k]maskedmerge[v]`,
        ].join(";");
        await ffmpeg([
          ...videoIn, ...audioIn, "-f", "m4v", "-framerate", rateStr(fps), "-i", clean,
          "-filter_complex", graph, "-map", "[v]", ...audioMap, "-fps_mode", "passthrough", ...codecArgs, o.output,
        ]);
      } else {
        await ffmpeg([...videoIn, ...audioIn, "-map", "0:v:0", ...audioMap, ...decodeTs, ...codecArgs, o.output]);
      }
    }
    if (o.raw) await ffmpeg([...bitstream, ...audioIn, "-map", "0:v:0", ...audioMap, ...copyTs, "-c:a", "pcm_s16le", o.raw]);
    const got = await countFrames(o.output);
    if (got !== undefined && got !== total) warnings.push(`output has ${got} frames, expected ${total}`);

    return {
      output: o.output,
      raw: o.raw,
      width: W,
      height: H,
      fps: rateStr(fps),
      frames: total,
      duration: frameToTime(total, fps),
      cuts,
      blooms: plan.blooms.map((b) => ({
        ...b,
        time: frameToTime(b.from - 1, fps),
        seconds: frameToTime(b.to - b.from + 1, fps),
      })),
      warnings,
      workDir: o.keepWork ? work : undefined,
    };
  } finally {
    if (!o.keepWork && !o.workDir) await rm(work, { recursive: true, force: true });
  }
}

async function countFrames(path: string): Promise<number | undefined> {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", path], { allowFail: true });
  const n = parseInt(stdout.toString().trim(), 10);
  return Number.isFinite(n) ? n : undefined;
}

async function decodePcm(path: string, start: number): Promise<Buffer> {
  const args = start > 0 ? ["-ss", String(start)] : [];
  const { stdout } = await ffmpeg([...args, "-i", path, "-map", "0:a:0", "-vn", "-ac", "2", "-ar", String(AUDIO_RATE), "-f", "s16le", "-"]);
  return stdout;
}

function fitPcm(pcm: Buffer, bytes: number): Buffer {
  if (pcm.length === bytes) return pcm;
  if (pcm.length > bytes) return pcm.subarray(0, bytes);
  return Buffer.concat([pcm, Buffer.alloc(bytes - pcm.length)]);
}

async function exportArgs(codec: "prores" | "h264", ext: string): Promise<string[]> {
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

// ---------- contact sheets ----------

export interface SheetOptions {
  start?: number;
  duration?: number;
  count?: number;
  cols?: number;
  width?: number;
  labels?: boolean;
}

/** Tile frames from a time range into one image so a person or an agent can check the result at a glance. */
export async function sheet(video: string, out: string, o: SheetOptions = {}): Promise<{ out: string; times: number[]; labels: boolean }> {
  const info = await probe(video);
  const start = Math.max(0, o.start ?? 0);
  const duration = Math.max(0.05, o.duration ?? Math.max(0.05, info.duration - start));
  const count = Math.max(1, Math.round(o.count ?? 24));
  const cols = Math.max(1, Math.round(o.cols ?? Math.min(6, count)));
  const rows = Math.ceil(count / cols);
  const width = even(o.width ?? 320);
  const rate = `${count}/${duration.toFixed(6)}`;
  const times = Array.from({ length: count }, (_, i) => +(start + (i * duration) / count).toFixed(3));
  const fr = info.fps;
  const label = `drawtext=text='%{pts\\:hms}  f%{eif\\:round(t*${fr.num}/${fr.den})\\:d}':x=6:y=6:fontsize=${Math.max(10, Math.round(width / 22))}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=3`;
  const base = (withLabel: boolean) => [
    "-ss", String(start), "-copyts", "-t", String(duration), "-i", video, "-map", "0:v:0",
    "-vf", [`fps=${rate}:start_time=${start}`, `scale=${width}:-2`, ...(withLabel ? [label] : []), `tile=${cols}x${rows}:padding=2:color=black`].join(","),
    "-frames:v", "1", "-update", "1", out,
  ];
  await mkdir(dirname(resolve(out)), { recursive: true });
  let labels = o.labels !== false;
  if (labels) {
    const r = await ffmpeg(base(true), { allowFail: true });
    if (r.code !== 0) labels = false; // no font available
  }
  if (!labels) await ffmpeg(base(false));
  await stat(out);
  return { out, times, labels };
}
