import { access, open, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { frameToTime, rateStr, type M4VStream, type Rational } from "../core";
import { builtins, compileControls, makeMask, type Controls, type ControlPlan } from "../core/controls";
import type { CutInfo } from "./pipeline";
import { ffmpeg, run } from "./ffmpeg";

function object(value: unknown, label: string) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(`${label} must be an object`);
}

export async function loadControls(path: string | undefined, overrides: Controls): Promise<ControlPlan | undefined> {
  if (!path && !Object.keys(overrides).length) return;
  const plan: ControlPlan = path ? JSON.parse(await readFile(path, "utf8")) : {};
  object(plan, "controls");
  for (const k of Object.keys(plan)) if (k !== "defaults" && k !== "cuts") throw Error(`unknown controls field: ${k}`);
  if (plan.cuts !== undefined) object(plan.cuts, "cuts");
  if (plan.defaults !== undefined) object(plan.defaults, "defaults");
  for (const c of [plan.defaults ?? {}, ...Object.values(plan.cuts ?? {})]) {
    object(c, "transition");
    if (path && typeof c.mask === "string" && !builtins.includes(c.mask)) c.mask = resolve(dirname(path), c.mask);
  }
  plan.defaults = { ...plan.defaults, ...overrides };
  return plan;
}

const here = dirname(fileURLToPath(import.meta.url));
export const nativeDir = import.meta.url.endsWith(".ts") ? resolve(here, "../../skill/datamosh/scripts/native") : join(here, "native");

async function mask(name: string, cols: number, rows: number) {
  if (builtins.includes(name)) return makeMask(name, cols, rows);
  await access(name);
  const { stdout } = await ffmpeg(["-i", resolve(name), "-frames:v", "1", "-vf", `scale=${cols}:${rows}:flags=area,format=gray`, "-f", "rawvideo", "-"]);
  if (stdout.length !== cols*rows) throw Error(`failed to read mask ${name}`);
  return stdout;
}

export async function controlledInput(plan: ControlPlan, stream: M4VStream, sequence: number[], cuts: CutInfo[],
  width: number, height: number, fps: Rational, work: string, moshed: string) {
  const bin = join(nativeDir, "mosh-decode");
  const cols = Math.ceil(width/16), rows = Math.ceil(height/16);
  const starts = cuts.length ? cuts.filter(c => c.melted) : [{ frame: 0, n: 0 }];
  for (const id of Object.keys(plan.cuts ?? {})) {
    if (!starts.some(c => c.n > 0 && String(c.n) === id)) throw Error(`control cut ${id} is not a melted cut`);
  }
  if (!starts.length) throw Error("motion controls need a melted cut or a single uncut shot");
  const gridCache = new Map<string, Uint8Array>();
  const events = new Map<number, { sample: ReturnType<typeof compileControls>; grid: Uint8Array }>();
  for (const start of starts) {
    const c = { ...plan.defaults, ...plan.cuts?.[start.n] };
    const sample = compileControls(c);
    const name = c.mask ?? "full";
    if (!gridCache.has(name)) gridCache.set(name, await mask(name, cols, rows));
    events.set(start.frame, { sample, grid: gridCache.get(name)! });
  }
  try { await access(bin); } catch { throw Error(`Native controls need one-time setup: sh "${join(nativeDir, 'build.sh')}"`); }
  const sidecar = join(work, "controls.bin"), raw = join(work, "controlled.yuv");
  const out = await open(sidecar, "w");
  try {
    const header = Buffer.alloc(16);
    header.write("MSH1");
    [width, height, sequence.length].forEach((n,i) => header.writeUInt32LE(n, 4+i*4));
    await out.writeFile(header);
    const packet = Buffer.alloc(12 + cols*rows);
    let start = -1;
    for (let i=0; i<sequence.length; i++) {
      const src = sequence[i], frame = stream.frames[src];
      // Drive controls by output slot, not VOP time (blooms duplicate VOPs).
      if (frame.type === "I") start = -1;
      if (events.has(i)) start = i;
      const event = events.get(start);
      const v = event?.sample(frameToTime(i-start, fps));
      packet.writeUInt32LE(frame.vop.length + (src === i ? frame.prefix.length : 0), 0);
      packet.writeFloatLE(v?.x ?? 1, 4);
      packet.writeFloatLE(v?.y ?? 1, 8);
      if (!event || !v?.strength) packet.fill(0, 12);
      else for (let j=0; j<event.grid.length; j++) packet[j+12] = Math.round(event.grid[j]*v.strength);
      await out.writeFile(packet);
    }
  } finally { await out.close(); }
  await run(bin, [moshed, sidecar, raw]);
  if ((await stat(raw)).size !== width*height*1.5*sequence.length) throw Error("controlled decode length mismatch");
  return ["-f", "rawvideo", "-pix_fmt", "yuv420p", "-video_size", `${width}x${height}`, "-framerate", rateStr(fps), "-i", raw];
}
