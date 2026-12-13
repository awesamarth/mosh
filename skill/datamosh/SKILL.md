---
name: datamosh
description: Real datamoshing of video files by breaking the actual compression (MPEG-4 I-frame removal and P-frame duplication) with ffmpeg. Melts one shot into the next, reverses or amplifies motion vectors, controls how long textures persist with animated settings and regional masks, heals back block by block, and can time effects to music. Use when the user asks to datamosh or mosh clips, wants a glitch/melt/pixel-bleed/compression transition between shots, a "Welcome to Heartbreak"/Takeshi Murata look, or wants frames to smear on a beat. Outputs edit-ready ProRes (.mov) or H.264 (.mp4).
---

# Datamosh

`scripts/mosh.mjs` does real codec moshing, not an optical-flow imitation. It re-encodes clips to MPEG-4 Part 2 with keyframes only where needed, then edits the compressed frames directly:

- **Melt (I-frame removal):** the keyframe at a cut is deleted. The next shot's motion and changes ("P-frames") are applied to the previous shot's last picture, so shot A gets dragged around by shot B's movement.
- **Bloom (P-frame duplication):** one frame's motion is repeated N times, so pixels keep sliding the same way and smear and swell.
- **Motion:** scale or reverse the actual MPEG-4 prediction vectors as each block is decoded.
- **Persistence:** attenuate the correction data on predicted blocks, globally or by region. This affects the next prediction too, not just the exported picture.
- **Heal:** after a melt, the next shot comes back macroblock by macroblock (or by fade, or a hard snap).

Frame count never changes, so audio stays in sync.

## Setup (if you are reading this from a link)

This file is one part of a skill folder. The CLI it uses, `scripts/mosh.mjs`, lives next to it. If you don't have that folder locally, set it up first:

1. **Install the skill (recommended).** This needs git and asks before writing to `~/.claude`:
   ```bash
   git clone --depth 1 https://github.com/awesamarth/mosh.git /tmp/mosh-src
   mkdir -p ~/.claude/skills && cp -R /tmp/mosh-src/skill/datamosh ~/.claude/skills/datamosh
   ```
   Then `<skill-dir>` below is `~/.claude/skills/datamosh`. Other agents can use any directory; the folder is self-contained.
2. **Or skip installing and use npm.** Wherever this file says `node <skill-dir>/scripts/mosh.mjs`, run `npx -y @awesamarth/mosh` instead (or `npm i -g @awesamarth/mosh`, then `mosh`). Melts, blooms, heals, music, sheets and exports all work this way. For the advanced decoder controls (motion, persistence, masks), use option 1 so the native build has a stable folder.

Either way, ffmpeg and Node 18+ are required (see below).

## Requirements

- `ffmpeg` and `ffprobe` on PATH (any normal build; `libx264` is used for .mp4 when present).
- Node 18+ or Bun. Run the script with `node <skill-dir>/scripts/mosh.mjs ...` (or `bun`). Below, `mosh` means that command.
- `scripts/mosh.mjs` is a built bundle; do not edit it.
- For motion, persistence or masks, check for executable `scripts/native/mosh-decode`. If missing or copied from another architecture, run `sh <skill-dir>/scripts/native/build.sh` once (macOS/Linux, Node, curl, tar with xz, C compiler and make). This builds a private decoder from checksum-pinned FFmpeg source; it does not replace system FFmpeg. Plain melts, blooms and heals need no compiler.
- Controlled exports temporarily use about 1.5 × width × height bytes per frame (about 2.8 GB at 1080p30 for 30 s). Check free space or set TMPDIR. Preview a short passage at working resolution: changing resolution changes the motion blocks.

Check first: `ffmpeg -version && node --version`. If ffmpeg is missing, tell the user to install it (`brew install ffmpeg`, `apt install ffmpeg`, `winget install ffmpeg`).

## Workflow

1. **Inspect the sources.**
   - `mosh info clip.mp4` shows size, fps, duration and audio.
   - `mosh cuts edit.mp4` lists the numbered cuts in an edited video.
   - For multiple clips, the joins are the cuts, numbered 1, 2, ... in order.
   - Look at the footage before choosing: `mosh sheet clip.mp4 -o /tmp/src.png`, then view the PNG.
2. **Plan.** For each cut: melt it or keep it clean, how long until it heals, and any blooms. If there is music, run `mosh onsets music.mp3` and plan around the strongest hits (see recipes).
3. **Render.** Use `mosh render ... -o out.mov`. Read the printed summary: cut numbers, times, frames, `MELT`/`clean`, heal times, blooms, and any `!` warnings.
4. **Verify visually.** Never skip this step.
   - Make a contact sheet around each effect, e.g. `mosh sheet out.mov --start <cut-0.3> --duration 2.5 --count 18 -o /tmp/check.png`. View the image.
   - Every tile is labelled with its time and frame number.
   - A melt is working if the tiles after the cut still show shot A's picture moving or warping, then shot B emerges.
5. **Iterate.** Compare a plain melt with a controlled pass on the same frames. Tune motion, persistence and decay before adding blooms. Inspect the end of the melt as closely as its onset. Don't introduce a timed reset just because there's a beat.
6. **Report.** Give the output path, what happens at each cut (with times), and the contact sheet if the user can see images.

Default to `.mov`: ProRes 422 HQ with PCM audio drops straight into DaVinci Resolve, Premiere or Final Cut. Use `.mp4` for sharing or web.

## Commands

```
mosh render <clip> [clip...] -o out.mov [options]
  --cuts auto|none|t,t     where cuts are. 1 clip: auto scene detection (default). Several clips: joins are
                           cuts; "auto" also detects cuts inside each clip. Times (s) work for 1 clip only.
  --melt all|none|n,n      which cuts melt, by number (default all)
  --heal <s>               the next shot returns this long after each melted cut (default never)
  --heal-style blocks|fade|cut   default blocks (macroblocks flip back in random order)
  --bloom <at:frames>      repeat one frame's motion. at = seconds (12.5), c2 (cut 2), c2+0.3. Repeatable.
  --bloom-mode auto|exact  auto (default) tests motion; exact keeps legacy frame choice, even on a still
  --motion <gain>          motion multiplier, default 1; --motion-x and --motion-y further scale each axis
  --direction forward|reverse    flip both axes without playing the clip backwards
  --persistence <0-100>    percentage of predicted-block correction to suppress, default 0
  --decay <seconds>        ramp suppression down to zero over this time, default 0 = no ramp
  --mask <name|image>      full, radial, edges, left, right, top, bottom, noise, or a grayscale image
  --controls <file.json>   defaults and per-cut settings, including animated curves (below)
  -q, --quality 1-31       MPEG-4 quantiser, default 3. 6-12 = blockier, crunchier.
  --fps / --width / --height / --fit cover|contain|stretch   working format (default: first clip's)
  --audio <file> [--audio-start s]   replace the soundtrack; --mute for none
  --codec prores|h264      override the codec picked from the extension (.mov ProRes, .mp4 H.264)
  --raw out.avi            also keep the raw broken MPEG-4 file (pure codec, heals are hard snaps)
  --threshold <n>          scene detection sensitivity 0-100, lower finds more cuts (default 10)
  --json                   machine-readable result
mosh cuts <clip> [clip...] [--threshold n] [--inside] [--json]
mosh sheet <video> -o sheet.png [--start s] [--duration s | --end s] [--count 24] [--cols 6] [--width 320]
mosh onsets <audio|video> [--top 12] [--min-gap 0.25] [--json]
mosh info <video> [--json]
```

Notes:
- `--heal` with a blocks or fade style composites a clean decode over the moshed one during the heal window. The mosh itself is still real; only the return is a composite. Use `--heal-style cut` or `--raw` for a 100% codec result.
- The working size and frame rate come from the first clip. Other clips are cropped to fill (`--fit cover`). Put the clip with the target format first, or set `--width/--height/--fps`.
- Output is 8-bit 4:2:0 after the MPEG-4 pass. At `-q 3` the loss is mild, but it's not a lossless round trip. For HDR or 10-bit grading, grade first and mosh the graded export.

## Direct decoder controls

Same `mosh render` command. No engine switch. Controls begin at each melted cut; the next melt restarts their clock without clearing the inherited pixels. A surviving I-frame stops them. For a single shot with no cuts they start at zero. Clean joins do not start an effect. Use MP4 or MOV: raw AVI stores compressed packets **before** these changes; `--raw` is only a comparison copy.

- Motion gains range from -16 to 16. 0 cancels predicted movement, 1 preserves it, 2 doubles it. Use `--motion-x=-1 --motion-y 1` for horizontal reversal only. Multipliers cannot create motion where none exists.
- Persistence reduces **inter-block residual coefficients** before inverse transformation. 100 removes these corrections, not independently coded blocks. It does not guarantee a frozen picture or preserve an exact percentage of the old image. Decay returns the correction strength to normal, **not** the image to a clean frame. Use `--heal` only if a guaranteed recovery is intended.
- Masks weight persistence, not motion. White means full requested suppression, black means normal corrections. The first frame of an image mask is scaled to the 16×16 macroblock grid. Masks are fixed in screen space; motion can carry pixels across boundaries. Radial favours the centre, edges the outside, left/right/top/bottom are gradients, noise is repeatable. Specify persistence with mask or decay.
- Motion, x, y and persistence accept numbers or linear curves `seconds:value,seconds:value`. Times increase from the melt, endpoints hold, and decay multiplies the persistence curve. To animate on a hit 0.5 s after a cut, use `--motion 0:1,0.5:3,1.5:1`. Do not confuse these automation points with codec I-frames.
- To vary by cut, create a JSON file and pass `--controls plan.json`. Cut numbers are 1-based **original cut numbers**, not the order of selected melts. Only list melted cuts. Precedence: numbered override > CLI > file defaults. Image paths in JSON are relative to the file. Use `full` to override an inherited mask.

```json
{
  "defaults": { "motion": 1.2, "persistence": 55, "decay": 3 },
  "cuts": {
    "1": { "mask": "radial", "motion": "0:1,0.5:2.5,2:1" },
    "2": { "direction": "reverse", "x": 0.5, "y": 1, "mask": "left", "persistence": "0:90,2:30", "decay": 0 }
  }
}
```

## Recipes

**Gentle, sustained texture carry-over**
```
mosh render a.mp4 b.mp4 --motion 1.2 --persistence 60 --decay 3 --mask radial -o slow.mov
```

**Rhythmic pull, then release (not a clean reset)**
```
mosh render a.mp4 b.mp4 --motion 0:1,0.3:3,1.5:1 --persistence 0:85,1:65,2:0 --bloom c1+0.25:6 -o pull.mp4
```

**Continuous, motion-driven datamosh (start here for seamless melts)**
```
mosh render statue.mp4 angel.mp4 tree.mp4 --melt all -o continuous.mov
```
- Omit `--heal` and start without blooms. Use only real shot boundaries as cuts. Never add a clean cut inside a shot just to end the distortion: an I-frame replaces the entire picture in one frame.
- Allow several seconds of incoming movement. Align silhouettes and try a moving subject against a steadier background. The new shot can emerge region by region; old details may persist across multiple cuts.
- Keep the next clean keyframe for an intentional scene change. The CLI's codec reset is an upper bound on carry-over, not a promise of how long it will be visible. Check frames just before and after it, not only the onset.
- If the old image vanishes too fast without a reset, try less camera shake, a different in-point or slower motion. If it barely changes, try more movement. Add blooms selectively: repeating one motion also skips the natural updates in those frames.

**Melt with a scheduled block recovery (different look)**
```
mosh render statue.mp4 angel.mp4 tree.mp4 --heal 2.5 -o melt.mov
```

**Mosh only some cuts of a finished edit**
```
mosh cuts edit.mp4                        # see the numbers
mosh render edit.mp4 --melt 2,5 --heal 2 -o edit_moshed.mov
```
If a cut is missed, lower `--threshold` (e.g. 6) or give exact times: `--cuts 4.2,9.75,15.1`.

**Melt plus bloom: shot B's first move smears across shot A**
```
mosh render a.mp4 b.mp4 --bloom c1+0.1:30 --heal 3 -o bloom_melt.mov
```

**Bloom inside one continuous shot (no cuts)**
```
mosh render dance.mp4 --cuts none --bloom 3.2:48 --bloom 7.9:24 -o smear.mp4
```
Pick a moment with clear, steady motion: a pan, a head turn, someone walking. The bloom repeats that motion.

**Prevent accidental freezes**
- Leave `--bloom-mode auto` on for music edits. Rate conversion can create near-duplicate frames even in a fast pan. The CLI tests each candidate by repeating its actual compressed P-frame and measuring the two repeats, not just the initial change. It keeps a usable source, otherwise borrows the nearest usable P-frame within ±4 frames without searching across a keyframe. Equal distances favour stronger movement.
- The source can change without moving the beat or repeat slots. For example, `source f443 (instead of f444)` with `f445–f450` still fills six slots starting at f445. A request on an I-frame normally anchors at the following P-frame. As before, long blooms can overwrite later cuts; check codec resets.
- If the neighbourhood is still, auto skips that bloom with a warning. Try a different time. Use `--bloom-mode exact` for deliberate holds or to reproduce older projects.
- This is a probe against the shot's I-frame before decoder controls, not a guarantee. Verify consecutive frames, especially with high persistence, zero motion gains, long blooms or a nearly blank reference. At 30 fps: `mosh sheet out.mp4 --start 14.7 --duration 0.4 --count 12 --cols 4 -o check.png`.

**Time melts to music**
1. `mosh onsets track.mp3 --top 12` gives the strongest hits, e.g. 4.05 s, 8.10 s, 12.2 s.
2. Trim the clips so the joins land on the hits. Cut k happens at the sum of the first k clip lengths. For example:
   `ffmpeg -ss <in> -t <len> -i src.mp4 -c:v libx264 -crf 16 -c:a aac clip1.mp4`
   For a cut at 4.05 s with clip 1 starting at 0, clip 1 is 4.05 s long. For the next cut at 8.10 s, clip 2 is 4.05 s long, and so on.
3. `mosh render clip1.mp4 clip2.mp4 clip3.mp4 --audio track.mp3 -o synced.mov`
   Use `--audio-start` if the music should start partway in.
4. Bloom on a later hit: `--bloom 12.2:20`.

**The "new shot emerges from the old subject" look** (e.g. one statue forming out of another)
- Choose two shots whose main subjects have a similar shape and sit in the same place in frame. This matters more than any setting.
- Where B's subject moves, A's pixels get pulled along. Where B is static, A stays.
- If the subjects don't line up, reframe clip B with ffmpeg before moshing, e.g. `-vf "scale=iw*1.2:-2,crop=1920:1080:x:y"`. Check both with `mosh sheet` until the subjects overlap.
- Start without a heal. If the centre disappears too quickly, try `--mask radial --persistence 65 --decay 3`. If the silhouette barely changes, pick a shot with stronger movement rather than cranking up persistence.

## Making it look good

- **Shot B's motion drives the melt.**
  - Slow, smooth camera moves (push-ins, pans, drifting handheld) give flowing melts.
  - A static B freezes A's last frame; only changing details appear.
  - A very fast or shaky B turns to noise quickly.
- **Matched shapes and positions across the cut** read as intentional. Random pairs read as broken video.
- **Heal length:**
  - 1-1.5 s: quick and punchy.
  - 2-3 s: dreamy.
  - No heal: let motion dictate recovery. Consecutive melted cuts can carry remnants forward.
- **Quality:** `-q 3` keeps it clean and painterly. `-q 8` and up adds chunky block artifacts.
- **Calm sound:** ambient or sparse music under a mosh, with the melt on a swell or a single soft hit, feels intentional. Busy, loud music makes it feel chaotic.
- Avoid moshing across a cut to black or white: there is no picture to drag around.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Looks like a plain cut | Check the summary says `MELT` for that cut and no `!` warnings. If the cut wasn't detected, add `--cuts` times or lower `--threshold`. |
| Picture freezes, nothing moves | Check bloom sources and skip warnings, shorten or remove the bloom, and check motion gains. If the incoming shot is static use a more active in-point. |
| Mosh never ends / whole edit stuck on one image | Add `--heal 2`, or `--melt` only some cuts. |
| Instantly resolves to B | B is mostly new content (big flashes, whip pans). Choose a calmer B or bloom earlier. |
| Sudden full reset | Check the reported codec reset and any `--heal`. Remove artificial clean cuts. Unexpected I-frames also reset prediction; changing persistence will not prevent that. |
| Wrong size or black bars | The first clip sets the size. Reorder clips or set `--width/--height`; use `--fit cover`. |
| `ffmpeg not found` | Install ffmpeg, or set `MOSH_FFMPEG` / `MOSH_FFPROBE` to the binaries. |
