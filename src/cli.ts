import { loadControls } from "./node/controls";
import { parseArgs } from "node:util";
import { probe, decodeAudioMono } from "./node/ffmpeg";
import { render, detectCuts, sheet, type BloomAt, type RenderOptions } from "./node/pipeline";
import { detectOnsets, parseRate, rateStr, frameToTime, type Fit } from "./core";

const VERSION = "0.1.0";

const HELP = `mosh ${VERSION}: real datamoshing (breaks the actual video compression) with ffmpeg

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
  --bloom-mode <mode>    auto (default): borrow nearby motion within the shot or skip a still bloom
                         exact: repeat the chosen P-frame even if still (legacy behavior)
  --motion <value>       vector multiplier (1), --motion-x / --motion-y multiply individual axes
  --direction <mode>     forward or reverse
  --persistence <0-100>  suppress inter-block corrections (0 = unchanged)
  --decay <seconds>      linearly release persistence after each melt
  --mask <name|image>    persistence weight: full, radial, edges, left, right, top, bottom, noise or image
  --controls <json>      file with defaults and numbered cuts; see SKILL.md. Motion, axes and
                         persistence accept curves like 0:1,0.5:3,2:1 (seconds after each cut).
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

const fail = (msg: string): never => {
  console.error(`mosh: ${msg}`);
  process.exit(1);
};

const num = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) fail(`${name} expects a number, got "${v}"`);
  return n;
};

const numList = (v: string, name: string) =>
  v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => num(s, name)!);

function parseBloom(spec: string): { at: BloomAt; length: number } {
  const m = /^\s*(?:c(\d+)(?:([+-])([\d.]+))?|([\d.]+))\s*:\s*(\d+)\s*$/i.exec(spec);
  if (!m) return fail(`--bloom "${spec}": use seconds:frames (3.5:30) or cutN[+s]:frames (c2:30, c2+0.5:30)`);
  const length = Number(m[5]);
  if (m[1]) return { at: { cut: Number(m[1]), offset: m[3] ? (m[2] === "-" ? -1 : 1) * Number(m[3]) : 0 }, length };
  return { at: Number(m[4]), length };
}

const fmt = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(3).padStart(6, "0")}`;

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") return console.log(HELP);
  if (cmd === "-v" || cmd === "--version") return console.log(VERSION);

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
        "bloom-mode": { type: "string" },
        motion: { type: "string" },
        "motion-x": { type: "string" },
        "motion-y": { type: "string" },
        direction: { type: "string" },
        persistence: { type: "string" },
        decay: { type: "string" },
        mask: { type: "string" },
        controls: { type: "string" },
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
        json: { type: "boolean" },
      },
    });
    if (!positionals.length) fail("render needs at least one clip");
    if (!v.output) fail("render needs -o <output>");
    const opts: RenderOptions = { inputs: positionals, output: v.output! };
    if (v.cuts) opts.cuts = v.cuts === "auto" || v.cuts === "none" ? v.cuts : numList(v.cuts, "--cuts");
    if (v.melt) opts.melt = v.melt === "all" || v.melt === "none" ? v.melt : numList(v.melt, "--melt");
    opts.heal = num(v.heal, "--heal");
    if (v["heal-style"]) {
      if (!["blocks", "fade", "cut"].includes(v["heal-style"])) fail("--heal-style must be blocks, fade or cut");
      opts.healStyle = v["heal-style"] as "blocks" | "fade" | "cut";
    }
    opts.blooms = (v.bloom ?? []).map(parseBloom);
    const mode = v["bloom-mode"] ?? "auto";
    opts.bloomMode = mode === "auto" || mode === "exact" ? mode : fail("--bloom-mode must be auto or exact");
    opts.controls = await loadControls(v.controls, Object.fromEntries(Object.entries({
      motion: v.motion, x: v["motion-x"], y: v["motion-y"], direction: v.direction,
      persistence: v.persistence, decay: v.decay, mask: v.mask,
    }).filter(([, value]) => value !== undefined)));
    opts.quality = num(v.quality, "--quality");
    if (v.fps) opts.fps = parseRate(v.fps) ?? fail(`bad --fps "${v.fps}"`);
    opts.width = num(v.width, "--width");
    opts.height = num(v.height, "--height");
    if (v.fit) {
      if (!["cover", "contain", "stretch"].includes(v.fit)) fail("--fit must be cover, contain or stretch");
      opts.fit = v.fit as Fit;
    }
    opts.audio = v.audio;
    opts.audioStart = num(v["audio-start"], "--audio-start");
    opts.mute = v.mute;
    if (v.codec) {
      if (v.codec !== "prores" && v.codec !== "h264") fail("--codec must be prores or h264");
      opts.codec = v.codec as "prores" | "h264";
    }
    opts.raw = v.raw;
    opts.threshold = num(v.threshold, "--threshold");
    opts.keepWork = v["keep-work"];
    opts.log = v.json ? undefined : (m) => console.error(`· ${m}`);
    const r = await render(opts);
    if (v.json) return console.log(JSON.stringify(r, null, 2));
    console.log(`\n✓ ${r.output}  ${r.width}x${r.height} @ ${r.fps} fps, ${r.frames} frames (${fmt(r.duration)})`);
    if (r.raw) console.log(`  raw broken stream: ${r.raw}`);
    if (!r.cuts.length) console.log("  no cuts");
    for (const c of r.cuts)
      console.log(
        `  cut ${c.n}  ${fmt(c.time)}  f${c.frame}  ${c.kind.padEnd(8)}  ${c.melted ? "MELT" : "clean"}${
          c.healFrame !== undefined ? `  planned heal at ${fmt(frameToTime(c.healFrame, parseRate(r.fps)!))}` : ""
        }${
          !c.melted ? "" : c.resetFrame === undefined ? "  no later codec reset"
            : `  codec reset f${c.resetFrame} (+${frameToTime(c.resetFrame - c.frame, parseRate(r.fps)!).toFixed(3)}s)`
        }`,
      );
    for (const b of r.blooms) {
      const note = b.source === b.from - 1 ? "" : ` (instead of f${b.from - 1})`;
      console.log(`  bloom ${fmt(b.time)}  f${b.from}–f${b.to}  (${b.seconds.toFixed(2)} s)  source f${b.source}${note}`);
    }
    for (const w of r.warnings) console.log(`  ! ${w}`);
    if (opts.heal === undefined && r.cuts.filter((c) => c.melted).length > 1)
      console.log("  tip: for continuous melts, leave --heal off and avoid extra clean cuts. Motion can replace pixels before a codec reset.");
    if (r.workDir) console.log(`  work files: ${r.workDir}`);
    return;
  }

  if (cmd === "cuts") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { threshold: { type: "string" }, json: { type: "boolean" }, fps: { type: "string" }, inside: { type: "boolean" } },
    });
    if (!positionals.length) fail("cuts needs a clip");
    const infos = await Promise.all(positionals.map(probe));
    const fps = v.fps ? (parseRate(v.fps) ?? fail("bad --fps")) : infos[0].fps;
    const threshold = num(v.threshold, "--threshold") ?? 10;
    const detectInside = positionals.length === 1 || !!v.inside;
    const out: { n: number; time: number; frame: number; kind: string; clip: number; score?: number }[] = [];
    let offset = 0;
    for (let i = 0; i < infos.length; i++) {
      if (i > 0) out.push({ n: 0, time: offset, frame: Math.round((offset * fps.num) / fps.den), kind: "boundary", clip: i });
      if (detectInside)
        for (const c of await detectCuts(infos[i].path, fps, threshold)) {
          const t = offset + frameToTime(c.frame, fps);
          out.push({ n: 0, time: t, frame: Math.round((t * fps.num) / fps.den), kind: "detected", clip: i, score: c.score });
        }
      offset += infos[i].duration;
    }
    out.forEach((c, i) => (c.n = i + 1));
    if (v.json) return console.log(JSON.stringify({ fps: rateStr(fps), cuts: out }, null, 2));
    if (!out.length) return console.log("no cuts found (try --threshold 6, or give times with render --cuts)");
    for (const c of out)
      console.log(`cut ${c.n}  ${fmt(c.time)}  f${c.frame}  ${c.kind}${c.score ? `  score ${c.score.toFixed(1)}` : ""}${infos.length > 1 ? `  (clip ${c.clip + 1})` : ""}`);
    if (infos.length > 1) console.log("(times across several clips are estimates; render prints exact ones)");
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
        "no-labels": { type: "boolean" },
      },
    });
    if (positionals.length !== 1) fail("sheet needs exactly one video");
    const start = num(v.start, "--start") ?? 0;
    const end = num(v.end, "--end");
    const r = await sheet(positionals[0], v.output ?? "sheet.png", {
      start,
      duration: num(v.duration, "--duration") ?? (end !== undefined ? end - start : undefined),
      count: num(v.count, "--count"),
      cols: num(v.cols, "--cols"),
      width: num(v.width, "--width"),
      labels: !v["no-labels"],
    });
    console.log(`${r.out}  ${r.times.length} frames, left→right, top→bottom${r.labels ? " (each labelled with time and frame number)" : ""}`);
    if (!r.labels) console.log(`times: ${r.times.join(", ")}`);
    return;
  }

  if (cmd === "onsets") {
    const { values: v, positionals } = parseArgs({
      args: rest,
      allowPositionals: true,
      options: { top: { type: "string" }, "min-gap": { type: "string" }, json: { type: "boolean" } },
    });
    if (positionals.length !== 1) fail("onsets needs one audio or video file");
    const sr = 22050;
    const samples = await decodeAudioMono(positionals[0], sr);
    const onsets = detectOnsets(samples, sr, { top: num(v.top, "--top") ?? 12, minGap: num(v["min-gap"], "--min-gap") ?? 0.25 });
    if (v.json) return console.log(JSON.stringify(onsets, null, 2));
    for (const o of onsets) console.log(`${fmt(o.time)}  ${o.time.toFixed(3)}s  ${"█".repeat(Math.max(1, Math.round(o.strength * 20)))}`);
    return;
  }

  if (cmd === "info") {
    const { values: v, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: "boolean" } } });
    if (positionals.length !== 1) fail("info needs one file");
    const i = await probe(positionals[0]);
    if (v.json) return console.log(JSON.stringify({ ...i, fps: rateStr(i.fps) }, null, 2));
    console.log(
      `${i.path}\n  ${i.displayWidth}x${i.displayHeight}${i.rotation ? ` (rotated ${i.rotation}°)` : ""} @ ${rateStr(i.fps)} fps, ${fmt(i.duration)}\n  video: ${i.videoCodec ?? "none"}, audio: ${i.audioCodec ?? "none"}`,
    );
    return;
  }

  fail(`unknown command "${cmd}". Run: mosh help`);
}

main().catch((e) => fail(e instanceof Error ? e.message : String(e)));
