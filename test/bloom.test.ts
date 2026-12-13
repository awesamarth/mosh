import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSequence, type VopType } from "../src/core";
import { motionScore } from "../src/node/bloom";
import { ffmpeg } from "../src/node/ffmpeg";
import { render } from "../src/node/pipeline";

const plan = (types: string, frame: number, scores: [number, number][]) =>
  buildSequence([...types] as VopType[], { melt: [], bloom: [{ frame, length: 2 }], motion: new Map(scores) });

test("auto keeps good sources, otherwise borrows motion without moving the beat", () => {
  const scores: [number, number][] = [[1, 8], [2, 0.001], [3, 12], [4, 23]];
  expect(plan("IPPPPP", 2, scores).blooms).toEqual([{source:3, from:3, to:4}]);
  expect(plan("IPPPPP", 3, scores).blooms).toEqual([{source:3, from:4, to:5}]);
  expect(plan("IPPPPP", 2, [[1, 2], [4, 5]]).sequence).toEqual([0,1,2,1,1,5]);
});

test("auto respects keyframes, one-frame shots and radius even with a stronger neighbour", () => {
  expect(plan("IPPIPPPP", 3, [[2, 10], [5, 1]]).blooms).toEqual([{source:5, from:5, to:6}]);
  expect(plan("IIPPPP", 0, [[2, 10]]).blooms).toEqual([]);
  expect(plan("IPPIPPPP", 2, [[4, 10]]).blooms).toEqual([]);
  expect(plan("IPPPPPPPP", 1, [[6, 10]]).blooms).toEqual([]);
});

test("exposure changes and tiny quantization errors do not count as movement", () => {
  expect(motionScore(Uint8Array.of(5,10,17,20), Uint8Array.of(55,61,67,69))).toBe(0);
});

test("converted duplicate is rescued; exact keeps the old freeze; static shots skip", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mosh-bloom-"));
  try {
    const a = join(dir,"pan.mp4"), b = join(dir,"still.mp4");
    for (const [path,source] of [[a,"testsrc2=s=640x192:r=12:d=1,crop=320:192:8*n:0"], [b,"color=red:s=320x192:r=24:d=1"]]) {
      await ffmpeg(["-f","lavfi","-i",source,"-c:v","libx264",path]);
    }
    const output = join(dir,"result.avi");
    const opts = {inputs:[a,b], output, fps:{num:24,den:1}, mute:true, blooms:[{at:13/24,length:4},{at:1.1,length:4}]};
    const changes = async () => {
      const {stdout} = await ffmpeg(["-i",output,"-vf","trim=start_frame=13:end_frame=18,scale=160:90,format=gray","-fps_mode","passthrough","-f","rawvideo","-"]);
      const frame = (i: number) => stdout.subarray(i*14400, (i+1)*14400);
      return [0,1,2,3].map(i => motionScore(frame(i), frame(i+1)));
    };
    const exact = await render({...opts,bloomMode:"exact"});
    expect(exact.blooms[0].source).toBe(13);
    expect(exact.blooms).toHaveLength(2);
    expect(Math.max(...await changes())).toBeLessThan(0.06);
    const auto = await render(opts);
    expect(auto.frames).toBe(48);
    expect(auto.blooms).toHaveLength(1);
    expect(auto.blooms[0]).toMatchObject({from:14,to:17,time:13/24});
    expect([12,14]).toContain(auto.blooms[0].source);
    expect(auto.warnings.join(" ")).toContain("no meaningful motion");
    expect(Math.min(...await changes())).toBeGreaterThan(0.06);
  } finally { await rm(dir,{recursive:true,force:true}); }
}, 60_000);
