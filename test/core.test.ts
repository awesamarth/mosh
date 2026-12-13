import { describe, expect, test } from "bun:test";
import { findStartCodes, parseM4V, serializeM4V, buildSequence, detectOnsets, parseRate, snapRate, timeToFrame, moshEncodeArgs } from "../src/core";

// Fake stream: VOL header + VOPs. VOP type lives in the top 2 bits of the byte after 00 00 01 B6.
const VOL = [0, 0, 1, 0x20, 0xaa, 0xbb];
const vop = (type: number, tag: number) => [0, 0, 1, 0xb6, type << 6, tag, tag];
const GOV = [0, 0, 1, 0xb3, 0x11];

function fake(types: number[]) {
  const bytes: number[] = [...VOL];
  types.forEach((t, i) => {
    if (t === 0 && i > 0) bytes.push(...GOV);
    bytes.push(...vop(t, i));
  });
  return new Uint8Array(bytes);
}

describe("m4v", () => {
  test("finds start codes", () => {
    expect(findStartCodes(new Uint8Array([9, 0, 0, 1, 5, 0, 0, 0, 1, 7]))).toEqual([1, 6]);
    expect(findStartCodes(new Uint8Array([0, 0, 2, 0, 0, 1]))).toEqual([3]);
  });

  test("parses frame types and keeps headers with their frame", () => {
    const s = parseM4V(fake([0, 1, 1, 0, 1]));
    expect(s.frames.map((f) => f.type)).toEqual(["I", "P", "P", "I", "P"]);
    expect([...s.frames[0].prefix]).toEqual(VOL);
    expect([...s.frames[3].prefix]).toEqual(GOV);
    expect(s.frames[1].prefix.length).toBe(0);
  });

  test("identity serialize round-trips byte for byte", () => {
    const buf = fake([0, 1, 1, 0, 1, 1]);
    const s = parseM4V(buf);
    expect(serializeM4V(s, s.frames.map((_, i) => i))).toEqual(buf);
  });

  test("moved frames drop their headers", () => {
    const s = parseM4V(fake([0, 1, 0, 1]));
    const out = serializeM4V(s, [0, 1, 1, 3]); // I-frame 2 replaced by P-frame 1
    const again = parseM4V(out);
    expect(again.frames.map((f) => f.type)).toEqual(["I", "P", "P", "P"]);
    expect(findStartCodes(out).filter((p) => out[p + 3] === 0xb3)).toHaveLength(0);
  });

  test("slot 0 must be the first frame", () => {
    const s = parseM4V(fake([0, 1]));
    expect(() => serializeM4V(s, [1, 1])).toThrow();
  });
});

describe("plan", () => {
  const T = (s: string) => s.split("") as ("I" | "P")[];

  test("melt replaces the keyframe with the previous P-frame", () => {
    const r = buildSequence(T("IPPPIPPP"), { melt: [4], bloom: [] });
    expect(r.sequence).toEqual([0, 1, 2, 3, 3, 5, 6, 7]);
    expect(r.melted).toEqual([4]);
  });

  test("melt right after frame 0 uses the next P-frame", () => {
    const r = buildSequence(T("IIPP"), { melt: [1], bloom: [] });
    expect(r.sequence).toEqual([0, 2, 2, 3]);
  });

  test("melting a P-frame warns and does nothing", () => {
    const r = buildSequence(T("IPPP"), { melt: [2], bloom: [] });
    expect(r.sequence).toEqual([0, 1, 2, 3]);
    expect(r.warnings.length).toBe(1);
  });

  test("bloom repeats one P-frame and keeps the frame count", () => {
    const r = buildSequence(T("IPPPPPPP"), { melt: [], bloom: [{ frame: 2, length: 3 }] });
    expect(r.sequence).toEqual([0, 1, 2, 2, 2, 2, 6, 7]);
    expect(r.sequence.length).toBe(8);
  });

  test("bloom starting on a keyframe moves to the next P-frame and swallows later keyframes", () => {
    const r = buildSequence(T("IPPPIPPPIP"), { melt: [4], bloom: [{ frame: 4, length: 5 }] });
    expect(r.sequence).toEqual([0, 1, 2, 3, 3, 5, 5, 5, 5, 5]);
  });

  test("bloom is clamped at the end", () => {
    const r = buildSequence(T("IPPP"), { melt: [], bloom: [{ frame: 2, length: 99 }] });
    expect(r.sequence).toEqual([0, 1, 2, 2]);
  });

  test("B-frames are rejected", () => {
    expect(() => buildSequence(["I", "B", "P"], { melt: [], bloom: [] })).toThrow();
  });
});

describe("encoding", () => {
  test("rates", () => {
    expect(parseRate("24000/1001")).toEqual({ num: 24000, den: 1001 });
    for (const num of [24, 30, 60]) expect(snapRate({ num, den: 1 })).toEqual({ num, den: 1 });
    expect(parseRate("29.97")).toEqual({ num: 30000, den: 1001 });
    expect(snapRate({ num: 5994, den: 100 })).toEqual({ num: 60000, den: 1001 });
    expect(parseRate("abc")).toBeNull();
    expect(timeToFrame(1.001, { num: 24000, den: 1001 })).toBe(24);
  });

  test("forced keyframes sit half a frame early", () => {
    const args = moshEncodeArgs(3, [24, 0, 24, 48], { num: 24, den: 1 });
    expect(args[args.indexOf("-force_key_frames") + 1]).toBe("0.979167,1.979167");
    expect(args).toContain("experimental");
  });
});

describe("onsets", () => {
  test("finds clicks in silence", () => {
    const sr = 22050;
    const x = new Float32Array(sr * 4);
    for (const t of [0.5, 1.7, 3.1]) for (let i = 0; i < 300; i++) x[Math.round(t * sr) + i] = Math.sin(i * 0.3) * (1 - i / 300);
    const found = detectOnsets(x, sr).map((o) => o.time);
    expect(found.length).toBe(3);
    [0.5, 1.7, 3.1].forEach((t, i) => expect(Math.abs(found[i] - t)).toBeLessThan(0.05));
  });
});
