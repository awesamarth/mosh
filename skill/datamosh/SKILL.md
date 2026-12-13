---
name: datamosh
description: Real datamoshing of video files by breaking the actual compression (MPEG-4 I-frame removal and P-frame duplication) with ffmpeg. Melts one shot into the next, smears and blooms motion, heals back block by block, and can time effects to music. Use when the user asks to datamosh or mosh clips, wants a glitch/melt/pixel-bleed/compression transition between shots, a "Welcome to Heartbreak"/Takeshi Murata look, or wants frames to smear on a beat. Outputs edit-ready ProRes (.mov) or H.264 (.mp4).
---

# Datamosh

`scripts/mosh.mjs` does real codec moshing, not an optical-flow imitation. It re-encodes clips to MPEG-4 Part 2 with keyframes only where needed, then edits the compressed frames directly:

- **Melt (I-frame removal):** the keyframe at a cut is deleted. The next shot's motion and changes ("P-frames") are applied to the previous shot's last picture, so shot A gets dragged around by shot B's movement.
- **Bloom (P-frame duplication):** one frame's motion is repeated N times, so pixels keep sliding the same way and smear and swell.
- **Heal:** after a melt, the next shot comes back macroblock by macroblock (or by fade, or a hard snap).

Frame count never changes, so audio stays in sync.

## Requirements

- `ffmpeg` and `ffprobe` on PATH (any normal build; `libx264` is used for .mp4 when present).
- Node 18+ or Bun. Run the script with `node <skill-dir>/scripts/mosh.mjs ...` (or `bun`). Below, `mosh` means that command.
- `scripts/mosh.mjs` is a built bundle; do not edit it.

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
5. **Iterate.** Adjust `--heal`, `--melt`, `--bloom` or `-q`, then re-render. Rendering is fast: seconds for short clips.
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

## Recipes

**Melt two or more clips into each other**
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

**Time melts to music**
1. `mosh onsets track.mp3 --top 12` gives the strongest hits, e.g. 4.05 s, 8.10 s, 12.2 s.
2. Trim the clips so the joins land on the hits. Cut k happens at the sum of the first k clip lengths. For example:
   `ffmpeg -ss <in> -t <len> -i src.mp4 -c:v libx264 -crf 16 -c:a aac clip1.mp4`
   For a cut at 4.05 s with clip 1 starting at 0, clip 1 is 4.05 s long. For the next cut at 8.10 s, clip 2 is 4.05 s long, and so on.
3. `mosh render clip1.mp4 clip2.mp4 clip3.mp4 --audio track.mp3 --heal 2 -o synced.mov`
   Use `--audio-start` if the music should start partway in.
4. Bloom on a later hit: `--bloom 12.2:20`.

**The "new shot emerges from the old subject" look** (e.g. one statue forming out of another)
- Choose two shots whose main subjects have a similar shape and sit in the same place in frame. This matters more than any setting.
- Where B's subject moves, A's pixels get pulled along. Where B is static, A stays.
- If the subjects don't line up, reframe clip B with ffmpeg before moshing, e.g. `-vf "scale=iw*1.2:-2,crop=1920:1080:x:y"`. Check both with `mosh sheet` until the subjects overlap.
- Then `--heal 2.5` (blocks) so B builds itself out of A block by block.

## Making it look good

- **Shot B's motion drives the melt.**
  - Slow, smooth camera moves (push-ins, pans, drifting handheld) give flowing melts.
  - A static B freezes A's last frame; only changing details appear.
  - A very fast or shaky B turns to noise quickly.
- **Matched shapes and positions across the cut** read as intentional. Random pairs read as broken video.
- **Heal length:**
  - 1-1.5 s: quick and punchy.
  - 2-3 s: dreamy.
  - No heal: the mosh lasts until the next clean keyframe, often the rest of the shot. That's good for a long melt, bad for many cuts in a row.
- **Quality:** `-q 3` keeps it clean and painterly. `-q 8` and up adds chunky block artifacts.
- **Calm sound:** ambient or sparse music under a mosh, with the melt on a swell or a single soft hit, feels intentional. Busy, loud music makes it feel chaotic.
- Avoid moshing across a cut to black or white: there is no picture to drag around.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Looks like a plain cut | Check the summary says `MELT` for that cut and no `!` warnings. If the cut wasn't detected, add `--cuts` times or lower `--threshold`. |
| Picture freezes, nothing moves | Shot B has almost no motion. Pick a moving B, add `--bloom cN+0.1:24`, or shorten `--heal`. |
| Mosh never ends / whole edit stuck on one image | Add `--heal 2`, or `--melt` only some cuts. |
| Instantly resolves to B | B is mostly new content (big flashes, whip pans). Choose a calmer B or bloom earlier. |
| `unexpected keyframes` warning | Harmless; the picture cleans up at those frames. |
| Wrong size or black bars | The first clip sets the size. Reorder clips or set `--width/--height`; use `--fit cover`. |
| `ffmpeg not found` | Install ffmpeg, or set `MOSH_FFMPEG` / `MOSH_FFPROBE` to the binaries. |
