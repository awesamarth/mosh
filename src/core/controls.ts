// CLI strings and JSON both support constants and "seconds:value,..." curves.
export interface Controls {
  motion?: string | number;
  x?: string | number;
  y?: string | number;
  direction?: "forward" | "reverse";
  persistence?: string | number;
  decay?: string | number;
  mask?: string;
}
export interface ControlPlan {
  defaults?: Controls;
  cuts?: Record<string, Controls>;
}

function numeric(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw Error(`invalid ${name}`);
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw Error(`${name} must be in [${min}, ${max}]`);
  return n;
}

function curve(value: unknown, name: string, min: number, max: number) {
  if (typeof value !== "string" || !value.includes(":")) {
    const fixed = numeric(value, name, min, max);
    return (_t: number) => fixed;
  }
  let last = -1;
  const points = value.split(",").map(pair => {
    const parts = pair.split(":");
    if (parts.length !== 2) throw Error(`${name}: use seconds:value,...`);
    const t = numeric(parts[0], `${name} time`, 0, Number.MAX_SAFE_INTEGER);
    if (t <= last) throw Error(`${name}: keyframe times must increase`);
    last = t;
    return { t, v: numeric(parts[1], name, min, max) };
  });
  return (t: number) => {
    if (t <= points[0].t) return points[0].v;
    for (let i = 1; i < points.length; i++) {
      const a = points[i-1], b = points[i];
      if (t <= b.t) return a.v + (b.v - a.v) * (t - a.t) / (b.t - a.t);
    }
    return points[points.length-1].v;
  };
}

export function compileControls(c: Controls) {
  for (const key of Object.keys(c))
    if (!["motion", "x", "y", "persistence", "mask", "decay", "direction"].includes(key)) throw Error(`unknown control: ${key}`);
  for (const [key, value] of Object.entries(c)) if (value == null) throw Error(`invalid ${key}`);
  if (c.direction !== undefined && c.direction !== "reverse" && c.direction !== "forward") throw Error("direction must be forward or reverse");
  if (c.mask !== undefined && (typeof c.mask !== "string" || !c.mask.trim())) throw Error("mask must be a name or image path");
  const sign = c.direction === "reverse" ? -1 : 1;
  const motion = curve(c.motion ?? 1, "motion", -16, 16);
  const x = curve(c.x ?? 1, "x", -16, 16), y = curve(c.y ?? 1, "y", -16, 16);
  const persistence = curve(c.persistence ?? 0, "persistence", 0, 100);
  const decay = numeric(c.decay ?? 0, "decay", 0, Number.MAX_SAFE_INTEGER);
  if ((decay || (c.mask && c.mask !== "full")) && c.persistence === undefined) throw Error("mask and decay need persistence (0-100)");
  return (t: number) => {
    const m = sign * motion(t);
    return { x: m * x(t), y: m * y(t), strength: persistence(t) / 100 * (decay ? Math.max(0, 1 - t/decay) : 1) };
  };
}

export const builtins = ["full", "radial", "edges", "left", "right", "top", "bottom", "noise"];
export function makeMask(name: string, cols: number, rows: number) {
  const grid = new Uint8Array(cols * rows);
  let seed = 31337;
  for (let i = 0; i < grid.length; i++) {
    const x = cols === 1 ? 0.5 : (i % cols) / (cols-1);
    const y = rows === 1 ? 0.5 : Math.floor(i/cols) / (rows-1);
    const r = Math.min(1, 2 * Math.hypot(x-0.5, y-0.5));
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const value = { full: 1, radial: 1-r, edges: r, left: 1-x, right: x, top: 1-y, bottom: y, noise: seed / 2**32 }[name];
    if (value === undefined) throw Error(`unknown mask ${name}`);
    grid[i] = Math.round(255 * value);
  }
  return grid;
}
