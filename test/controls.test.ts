import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileControls, makeMask, type ControlPlan } from "../src/core/controls";
import { loadControls, nativeDir } from "../src/node/controls";
import { render } from "../src/node/pipeline";
import { ffmpeg, probe } from "../src/node/ffmpeg";

describe("motion controls", () => {
  test("linear curves hold endpoints; axis gains, direction and decay compose", () => {
    const sample = compileControls({ motion: "0:1,1:3,2:1", x: 2, y: -1, direction: "reverse", persistence: "0:100,1:50", decay: 2 });
    expect(sample(0.5)).toEqual({ x: -4, y: 2, strength: 0.5625 });
    expect(sample(4)).toEqual({ x: -2, y: 1, strength: 0 });
    expect(compileControls({})(0)).toEqual({ x: 1, y: 1, strength: 0 });
  });
  test("bad controls never silently render", () => {
    for (const c of [{ mask: "radial" }, { decay: -1 }, { persistence: 101 }, { motion: "0:1,0:2" }, { x: "1:NaN" }, { y: "1:" }])
      expect(() => compileControls(c)).toThrow();
  });
  test("spatial masks have stable direction and noise", () => {
    expect([...makeMask("left", 3, 1)]).toEqual([255,128,0]);
    expect(makeMask("radial", 3, 3)[4]).toBe(255);
    expect(makeMask("edges", 3, 3)[4]).toBe(0);
    expect(makeMask("noise", 8, 8)).toEqual(makeMask("noise", 8, 8));
  });
});

// Run after bun run build:native. Ordinary CLI users need no compiler.
test.skipIf(!existsSync(join(nativeDir, "mosh-decode")))("controlled decode: real vectors, residuals, image mask, blooms, clean resets and audio", async () => {
  const dir = await mkdtemp(join(tmpdir(), "motion-"));
  try {
    const a = join(dir, "a.mp4"), b = join(dir, "b.mp4");
    await ffmpeg(["-f","lavfi","-i","testsrc2=s=320x192:r=24:d=1","-f","lavfi","-i","sine=d=1","-c:v","libx264","-c:a","aac",a]);
    await ffmpeg(["-f","lavfi","-i","mandelbrot=s=320x192:r=24,trim=duration=1","-pix_fmt","yuv420p","-c:v","libx264",b]);
    const output = join(dir, "controlled.mp4");
    const run = async (controls: ControlPlan) => {
      const r = await render({ inputs:[a,b,a], output, workDir:dir, controls, melt:[1], blooms:[{at:1.4,length:3}] });
      expect(r.frames).toBe(72);
      expect(r.warnings).toEqual([]);
      return readFile(join(dir, "controlled.yuv"));
    };
    const base = await run({ defaults:{ motion:1 } });
    const reverse = await run({ defaults:{ direction:"reverse" } });
    const held = await run({ defaults:{ persistence:100 } });
    const size = 320*192*3/2;
    for (const changed of [reverse, held]) {
      expect(base.subarray(0,24*size).equals(changed.subarray(0,24*size))).toBe(true);
      expect(base.subarray(24*size,48*size).equals(changed.subarray(24*size,48*size))).toBe(false);
      expect(base.subarray(48*size).equals(changed.subarray(48*size))).toBe(true);
    }
    const pgm = Buffer.concat([Buffer.from("P5\n20 12\n255\n"), Buffer.from(Array.from({length:240}, (_,i) => i%20 < 10 ? 255 : 0))]);
    await writeFile(join(dir,"mask.pgm"), pgm);
    const config = join(dir,"plan.json");
    await writeFile(config, JSON.stringify({ defaults:{motion:2}, cuts:{1:{motion:1,mask:"mask.pgm",persistence:100}} }));
    const masked = await run((await loadControls(config, {motion:3}))!);
    // First controlled prediction has identical reference pixels, so each half
    // must equal its own unmasked counterpart. Later motion can cross the seam.
    for (let row=0; row<192; row++) {
      const j = 24*size + row*320;
      expect(masked.subarray(j,j+160).equals(held.subarray(j,j+160))).toBe(true);
      expect(masked.subarray(j+160,j+320).equals(base.subarray(j+160,j+320))).toBe(true);
    }
    expect(masked.equals(held)).toBe(false);
    expect(masked.equals(base)).toBe(false);
    expect((await probe(output)).hasAudio).toBe(true);
    await expect(run({cuts:{2:{motion:2}}})).rejects.toThrow("not a melted cut");
  } finally { await rm(dir, {recursive:true, force:true}); }
}, 60_000);
