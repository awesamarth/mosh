import { spawn } from "node:child_process";
import { parseRate, snapRate, type Rational } from "../core/encoding";

export const FFMPEG = process.env.MOSH_FFMPEG || "ffmpeg";
export const FFPROBE = process.env.MOSH_FFPROBE || "ffprobe";

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export function run(bin: string, args: string[], opts: { allowFail?: boolean } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return reject(e);
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" ? new Error(`${bin} not found. Install ffmpeg (brew install ffmpeg / apt install ffmpeg) or set MOSH_FFMPEG.`) : e),
    );
    child.on("close", (code) => {
      const res = { code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") };
      if (res.code !== 0 && !opts.allowFail) {
        const tail = res.stderr.trim().split("\n").slice(-8).join("\n");
        reject(new Error(`${bin} failed (exit ${res.code})\n  ${bin} ${args.map(q).join(" ")}\n${tail}`));
      } else resolve(res);
    });
  });
}

const q = (s: string) => (/^[\w./:=,+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

export const ffmpeg = (args: string[], opts?: { allowFail?: boolean }) =>
  run(FFMPEG, ["-hide_banner", "-nostdin", "-y", ...args], opts);

export interface MediaInfo {
  path: string;
  width: number;
  height: number;
  /** Display size after rotation metadata. */
  displayWidth: number;
  displayHeight: number;
  rotation: number;
  fps: Rational;
  duration: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
}

export async function probe(path: string): Promise<MediaInfo> {
  const { stdout } = await run(FFPROBE, ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]);
  const j = JSON.parse(stdout.toString("utf8"));
  const streams: any[] = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  let rotation = 0;
  if (v) {
    const sd = (v.side_data_list ?? []).find((d: any) => d.rotation !== undefined);
    rotation = Number(sd?.rotation ?? v.tags?.rotate ?? 0);
    rotation = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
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
    audioCodec: a?.codec_name,
  };
}

let encoderCache: Set<string> | null = null;
export async function hasEncoder(name: string): Promise<boolean> {
  if (!encoderCache) {
    const { stdout } = await run(FFMPEG, ["-hide_banner", "-encoders"]);
    encoderCache = new Set(
      stdout
        .toString()
        .split("\n")
        .map((l) => l.trim().split(/\s+/)[1])
        .filter(Boolean),
    );
  }
  return encoderCache.has(name);
}

/** Decode the first audio track to mono float32 PCM. */
export async function decodeAudioMono(path: string, sampleRate = 22050): Promise<Float32Array> {
  const { stdout } = await ffmpeg(["-i", path, "-map", "0:a:0", "-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-"]);
  const copy = new Uint8Array(stdout.byteLength);
  copy.set(stdout);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}
