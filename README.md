# mosh

Free, open-source **real** datamoshing. It breaks the actual video compression instead of faking it with optical flow. Melt one shot into the next, bloom motion into smears, and let the next shot rebuild itself block by block. Output is edit-ready ProRes or H.264.

```
mosh render statue.mp4 angel.mp4 --heal 2.5 -o melt.mov
```

Surfaces:
- **CLI** (`mosh`)
- **Claude skill** (`skill/datamosh`)
- Planned: web app (ffmpeg.wasm), DaVinci Resolve integration

## Install

Everything needs `ffmpeg`/`ffprobe` on PATH (`brew install ffmpeg`, `sudo apt install ffmpeg`, `winget install ffmpeg`) and Node 18+ (or Bun).

**CLI**

```bash
npm i -g @awesamarth/mosh      # or: bun add -g @awesamarth/mosh
mosh help
# or without installing:
npx @awesamarth/mosh help
```

**Claude skill**

```bash
git clone https://github.com/awesamarth/mosh.git
mkdir -p ~/.claude/skills
cp -R mosh/skill/datamosh ~/.claude/skills/datamosh
```

Then ask Claude something like "datamosh these two clips together and heal after 2 seconds."

Copy the entire skill folder. Basic rendering needs no compilation. For direct decoder controls on macOS or Linux, run `bun run build:native` in this repo or `sh scripts/native/build.sh` inside the skill (Node, C compiler, make, curl, tar/xz). Rebuild when changing platforms. The script verifies FFmpeg 7.1.2 by SHA-256 and builds a private helper, not a replacement system FFmpeg. For offline builds set `MOSH_ARCHIVE` to the absolute path of the matching release tar.xz.

```bash
node skill/datamosh/scripts/mosh.mjs render a.mp4 b.mp4 --motion 0:1,0.5:3,2:1 --persistence 80 --mask radial --decay 3 -o out.mp4
```

The [skill guide](skill/datamosh/SKILL.md) covers motion axes, reversal, masks, timing, JSON per-cut overrides, and storage requirements.

## CLI

```bash
mosh help      # from a clone: node skill/datamosh/scripts/mosh.mjs help, or bun src/cli.ts help
```

| Command | What it does |
|---|---|
| `mosh render <clips...> -o out.mov` | Join clips and melt the cuts, or mosh the cuts in one edited video. Options: `--melt`, `--heal`, `--heal-style`, `--bloom`, `--audio`, `-q`, … |
| `mosh cuts <clips...>` | Numbered list of cuts (scene detection) |
| `mosh sheet <video> -o x.png` | Contact sheet with time and frame labels, for checking results |
| `mosh onsets <audio>` | Strongest hits in a track, for timing melts to music |
| `mosh info <video>` | Size, fps, duration, audio |

## Motion-aware blooms

`--bloom 14.8:6` now probes the requested P-frame and neighbouring packets by decoding short repeat sequences. Auto mode keeps the original if it moves; otherwise it borrows a source from up to four frames away in the same keyframe interval. The repeat window and audio stay in place. If no candidate moves, the CLI skips the bloom with a warning. `--bloom-mode exact` bypasses analysis and restores legacy behaviour. The CLI prints the actual source frame; in JSON compare `blooms[].source` with `from - 1`. Probes estimate visible motion before optional decoder controls, not final playback.

## How it works

1. Each clip is normalised (size, constant fps) and encoded to MPEG-4 Part 2 (`mpeg4`) with these settings:
   - No B-frames.
   - Scene-cut keyframes disabled.
   - The 600-frame GOP cap lifted (`-strict experimental`).
   - Keyframes forced only at cuts and heal points.
2. `src/core/m4v.ts` splits the elementary stream into frames by start code. The frame type is the two bits after `00 00 01 B6`.
3. `src/core/plan.ts` builds a new frame order:
   - Melted keyframes are replaced by a neighbouring P-frame.
   - Blooms overwrite the following slots with one repeated P-frame.
   - Frame count is unchanged, so audio stays in sync.
4. With controls, `src/node/controls.ts` sends the same stream plus indexed control data to the private decoder. It modifies forward vectors and inter residual coefficients at macroblock reconstruction; intra blocks remain intact. Without controls the standard FFmpeg decoder runs as before.
5. System FFmpeg rebuilds timestamps and exports.
   - Block and fade heals composite a clean decode through a macroblock-grid mask during the heal window.
   - The raw `.avi` output is the untouched broken stream.

`src/core` has no Node imports, so the web app can reuse it with ffmpeg.wasm.

## Develop

```bash
bun install
bun test           # unit tests + end-to-end tests that check the picture really melts (needs ffmpeg)
bun run typecheck
bun run build      # rebuilds skill/datamosh/scripts/mosh.mjs
```

## License

MIT for the project code, except `skill/datamosh/scripts/native/`, which is an FFmpeg patch and helper licensed LGPL-2.1-or-later (see its [LICENSE](skill/datamosh/scripts/native/LICENSE)). The locally built decoder links modified FFmpeg; the generated binary is not tracked or published. See the [build script and hook](skill/datamosh/scripts/native/) and [FFmpeg licensing](https://ffmpeg.org/legal.html) before redistributing binaries.
