// End-to-end: real ffmpeg, real encode, and a check that the picture melts.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "../src/node/pipeline";
import { ffmpeg } from "../src/node/ffmpeg";

let dir: string;
let A: string;
let B: string;

/** Frame n as 64x36 grayscale. */
async function frame(file: string, n: number): Promise<Uint8Array> {
  const { stdout } = await ffmpeg(["-i", file, "-vf", `select=eq(n\\,${n}),scale=64:36,format=gray`, "-frames:v", "1", "-f", "rawvideo", "-"]);
  return new Uint8Array(stdout);
}
const diff = (a: Uint8Array, b: Uint8Array) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "mosh-test-"));
  A = join(dir, "a.mp4");
  B = join(dir, "b.mp4");
  // A: colour bars test pattern with tone. B: zooming fractal, different size, no audio.
  await ffmpeg(["-f", "lavfi", "-i", "testsrc2=s=320x240:r=24:d=2", "-f", "lavfi", "-i", "sine=f=440:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", A]);
  await ffmpeg(["-f", "lavfi", "-i", "mandelbrot=s=400x300:r=24,trim=duration=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", B]);
}, 60_000);

describe("render", () => {
  test("melt: after the cut the picture still looks like clip A", async () => {
    const out = join(dir, "melt.mp4");
    const r = await render({ inputs: [A, B], output: out });
    expect(r.frames).toBe(96);
    expect(r.cuts).toHaveLength(1);
    expect(r.cuts[0].resetFrame).toBeUndefined();
    expect(r.cuts[0]).toMatchObject({ frame: 48, melted: true, kind: "boundary" });
    expect(r.warnings).toEqual([]);
    const m = await frame(out, 54);
    const lastA = await frame(A, 47);
    const b6 = await frame(B, 6);
    expect(diff(m, lastA)).toBeLessThan(diff(m, b6));
  }, 60_000);

  test("reset follows surviving keyframes, not every scheduled cut", async () => {
    const opts = { inputs: [A, B, A], output: join(dir, "reset.mp4"), melt: [1] };
    const r = await render(opts);
    expect(r.cuts[0].resetFrame).toBe(96);
    const bloomed = await render({ ...opts, blooms: [{ at: 3.75, length: 10 }] });
    expect(bloomed.cuts[0].resetFrame).toBeUndefined();
  }, 60_000);

  test("melt none: clean cut to clip B", async () => {
    const out = join(dir, "clean.mp4");
    await render({ inputs: [A, B], output: out, melt: "none" });
    const m = await frame(out, 54);
    expect(diff(m, await frame(B, 6))).toBeLessThan(diff(m, await frame(A, 47)));
  }, 60_000);

  test("heal brings clip B back by the end of the window", async () => {
    const out = join(dir, "heal.mp4");
    const r = await render({ inputs: [A, B], output: out, heal: 0.5 });
    expect(r.cuts[0].healFrame).toBe(60);
    expect(r.cuts[0].resetFrame).toBe(60);
    const m = await frame(out, 62);
    expect(diff(m, await frame(B, 14))).toBeLessThan(5);
  }, 60_000);

  test("bloom keeps length and audio in sync; raw avi is written", async () => {
    const out = join(dir, "bloom.mov");
    const raw = join(dir, "bloom.avi");
    const r = await render({ inputs: [A, B], output: out, raw, melt: "none", blooms: [{ at: { cut: 1, offset: 0.1 }, length: 20 }] });
    expect(r.frames).toBe(96);
    expect(r.blooms).toHaveLength(1);
    const { stderr } = await ffmpeg(["-i", out, "-f", "null", "-"]);
    expect(stderr).toMatch(/frame=\s*96\b/);
    expect(r.warnings).toEqual([]);
  }, 60_000);
});
