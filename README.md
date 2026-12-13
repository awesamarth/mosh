# mosh

Free, open-source **real** datamoshing. It breaks the actual video compression instead of faking it with optical flow. Melt one shot into the next, bloom motion into smears, and let the next shot rebuild itself block by block. Output is edit-ready ProRes or H.264.

```
mosh render statue.mp4 angel.mp4 --heal 2.5 -o melt.mov
```

Surfaces:
- **CLI** (`mosh`)
- **Claude skill** (`skill/datamosh`)
- Planned: web app (ffmpeg.wasm), DaVinci Resolve integration

## Install the Claude skill

Needs `ffmpeg` and Node 18+ (or Bun).

```bash
# Claude Code: personal skill
ln -s "$(pwd)/skill/datamosh" ~/.claude/skills/datamosh
```

Then ask Claude something like "datamosh these two clips together and heal after 2 seconds."

The skill folder is self-contained: `SKILL.md` plus the bundled CLI in `scripts/mosh.mjs`. You can copy it anywhere.

## CLI

```bash
node skill/datamosh/scripts/mosh.mjs help      # or: bun src/cli.ts help
```

| Command | What it does |
|---|---|
| `mosh render <clips...> -o out.mov` | Join clips and melt the cuts, or mosh the cuts in one edited video. Options: `--melt`, `--heal`, `--heal-style`, `--bloom`, `--audio`, `-q`, … |
| `mosh cuts <clips...>` | Numbered list of cuts (scene detection) |
| `mosh sheet <video> -o x.png` | Contact sheet with time and frame labels, for checking results |
| `mosh onsets <audio>` | Strongest hits in a track, for timing melts to music |
| `mosh info <video>` | Size, fps, duration, audio |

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
4. ffmpeg decodes the broken stream, rebuilds timestamps, and exports.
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

MIT
