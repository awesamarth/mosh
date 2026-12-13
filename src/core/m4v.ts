// MPEG-4 Part 2 (Xvid/DivX-style) elementary stream: split into frames, rebuild.
// Every unit starts with a 00 00 01 xx start code. A frame is any header units
// (VOS/VO/VOL/GOV/user data) followed by one VOP (start code 0xB6).
// The two bits after the VOP start code give the frame type.

export type VopType = "I" | "P" | "B" | "S";
const VOP_TYPES: VopType[] = ["I", "P", "B", "S"];
const VOP_START = 0xb6;

export interface M4VFrame {
  type: VopType;
  /** Header units sent before this VOP (stream config, GOV). Only needed when the frame plays in its original slot. */
  prefix: Uint8Array;
  /** The VOP itself: start code + coded picture. */
  vop: Uint8Array;
}

export interface M4VStream {
  frames: M4VFrame[];
  /** Bytes after the last VOP (e.g. end-of-sequence code). */
  trailer: Uint8Array;
}

/** Byte offsets of every 00 00 01 start code. */
export function findStartCodes(buf: Uint8Array): number[] {
  const out: number[] = [];
  const n = buf.length;
  for (let i = 0; i + 2 < n; i++) {
    const c = buf[i + 2];
    if (c > 1) {
      i += 2; // no start code can begin at i, i+1 or i+2
      continue;
    }
    if (c === 1 && buf[i + 1] === 0 && buf[i] === 0) {
      out.push(i);
      i += 2;
    }
  }
  return out;
}

export function parseM4V(buf: Uint8Array): M4VStream {
  const starts = findStartCodes(buf);
  if (starts.length === 0) throw new Error("not an MPEG-4 Part 2 elementary stream (no start codes)");
  const frames: M4VFrame[] = [];
  let pending = 0;
  for (let k = 0; k < starts.length; k++) {
    const s = starts[k];
    if (buf[s + 3] !== VOP_START) continue;
    if (s + 4 >= buf.length) throw new Error(`truncated VOP at byte ${s}`);
    const e = k + 1 < starts.length ? starts[k + 1] : buf.length;
    frames.push({
      type: VOP_TYPES[buf[s + 4] >> 6],
      prefix: buf.subarray(pending, s),
      vop: buf.subarray(s, e),
    });
    pending = e;
  }
  if (frames.length === 0) throw new Error("stream contains no frames (VOPs)");
  return { frames, trailer: buf.subarray(pending) };
}

/**
 * Build a new stream. sequence[slot] = index of the source frame that plays in that slot.
 * A frame in its original slot keeps its header units; moved or repeated frames are emitted as bare VOPs.
 */
export function serializeM4V(stream: M4VStream, sequence: number[]): Uint8Array {
  if (sequence[0] !== 0) throw new Error("slot 0 must hold the first frame (it carries the stream headers)");
  const parts: Uint8Array[] = [];
  let size = 0;
  const push = (p: Uint8Array) => {
    if (p.length) {
      parts.push(p);
      size += p.length;
    }
  };
  for (let slot = 0; slot < sequence.length; slot++) {
    const src = sequence[slot];
    const f = stream.frames[src];
    if (!f) throw new Error(`sequence slot ${slot} points at missing frame ${src}`);
    if (src === slot) push(f.prefix);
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

/** Concatenate independently encoded segments (same size/fps/encoder settings) into one frame list. */
export function concatStreams(streams: M4VStream[]): { stream: M4VStream; offsets: number[] } {
  const frames: M4VFrame[] = [];
  const offsets: number[] = [];
  for (const s of streams) {
    offsets.push(frames.length);
    frames.push(...s.frames);
  }
  return { stream: { frames, trailer: streams.at(-1)?.trailer ?? new Uint8Array() }, offsets };
}
