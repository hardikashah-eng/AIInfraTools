# AIInfraTools promo video

Made with [Remotion](https://www.remotion.dev) (React), in two cuts from the same scenes:

| Cut | Size | Length | For |
| --- | --- | --- | --- |
| `out/aiinfratools-promo.mp4` | 1920×1080 | 69 s | YouTube, talks, the GitHub release |
| `out/aiinfratools-promo-github.mp4` | 1920×1080, under 10 MB | 69 s | dropping into the README (GitHub's limit for a video there on a free plan) |
| `out/aiinfratools-promo-linkedin.mp4` | 1080×1350 (4:5) | 61 s | LinkedIn's feed, which shows 4:5 largest on phones |

It opens on what's different, fully drawn from the first frame (the thumbnail a feed shows before it plays): agent
and GPU optimization, a live twin, hybrid cloud, tracing, safe infra changes and outage drills in one toolkit. Then
agent traffic, the plan → verify → account loop, deploy anywhere (0.4.0) and the MCP server. Every figure on screen comes from
running the tools in this repository or from TraceLab; each scene's comment in [src/scenes.tsx](src/scenes.tsx) names
the source, and small lines on screen mark demo data and the schematic.

```bash
cd video
npm install
npm run studio                                   # preview and edit in the browser
node scripts/render-scenes.mjs --github          # landscape, with music, plus the under-10 MB copy
node scripts/render-scenes.mjs --format linkedin # the 4:5 cut, with music
```

Each scene renders to its own file and the files are joined without re-encoding, so a change re-renders only that
scene: `--only Verify`. `--stills` renders each scene's busiest frame to `out/stills/` for a quick look. On a machine
where Remotion can't download its headless Chrome, pass `--browser /path/to/chrome` (or set `REMOTION_BROWSER`).

**Music.** [scripts/make-music.py](scripts/make-music.py) synthesizes a light track (pads, a plucked arpeggio, soft
bass; 100 BPM) to the video's length, so there is nothing to license or credit. The render levels it to −16 LUFS and
fades it out with the picture. To use a track of your own instead, pass `--music FILE`; `--no-music` leaves it silent.

Seconds are for the landscape cut (LinkedIn's in brackets where shorter).

| Scene | Seconds | What it shows | Figures from |
| --- | --- | --- | --- |
| Unique | 6.5 | seven capabilities in one toolkit, each naming the tool that does it | the repository |
| Hook | 5 | agents aren't chat traffic: growing context, 96% re-read from cache; will a change slow them or cost tasks? | TraceLab via `harness-ledger/docs/VALIDATION-TRACELAB.md` |
| Loop | 6 | which tool does what | |
| Sizer | 7 | DeepSeek-V4-Pro on B200: 24 GPUs, 5 nodes; Kimi K3 on one Vera Rubin rack | `inference-sizer/tools/size.mjs` |
| FleetScope | 7 (6) | hybrid on-prem + neocloud replay, the first bottleneck, an outage drill | the page, "Hybrid chat burst" |
| Verify | 7 (6.5) | agent sessions replayed on before and after; predicted vs measured, roll back; canary steps wait for a person | `aiinfra report --demo` |
| Diagnose | 6.5 | a real week of the Philly cluster: 9 incidents, a $6,914/week plan | `aiinfra demo` |
| Account | 6.5 | useful/idle/lost; the biggest saving; cost per resolved task | `gpu-ledger demo`, `aiinfra report --demo` |
| Deploy | 7 | `up.sh`, every target, hub and sites | 0.4.0 |
| Agents | 5 | `claude mcp add aiinfra …` | |
| Outro | 5.5 | `npx aiinfra-tools demo`, the repository | |

Scene order and lengths are in [src/scenes-index.mjs](src/scenes-index.mjs); colours and fonts in
[src/theme.ts](src/theme.ts). The screenshots in `public/` come from the tools' built pages
([scripts/screenshots.py](scripts/screenshots.py)). Fonts are Inter and JetBrains Mono (SIL OFL), from npm.

Remotion is free for individuals and companies of up to three people; larger companies need a
[company license](https://www.remotion.dev/license) to render with it.
