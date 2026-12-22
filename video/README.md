# AIInfraTools promo video

Made with [Remotion](https://www.remotion.dev) (React), in two cuts from the same scenes:

| Cut | Size | Length | For |
| --- | --- | --- | --- |
| `out/aiinfratools-promo.mp4` | 1920×1080 | 45 s | YouTube, talks, the GitHub release |
| `out/aiinfratools-promo-github.mp4` | 1920×1080, under 10 MB | 45 s | dropping into the README (GitHub's limit for a video there on a free plan) |
| `out/aiinfratools-promo-linkedin.mp4` | 1080×1350 (4:5) | 45 s | LinkedIn's feed, which shows 4:5 largest on phones |

It follows a 45-second storyboard, one scene per beat. The hook is fully drawn from the first frame (the thumbnail a
feed shows before it plays). Every figure on screen comes from running the tools in this repository; each scene's
comment in [src/scenes.tsx](src/scenes.tsx) names the source, and small lines on screen mark demo data and the schematic.

| Time | Beat | On screen | Figures from |
| --- | --- | --- | --- |
| 00–04 | Hook | "Your AI agents aren't chat traffic. Why are we sizing GPU fleets as if they were?" over a schematic agent session | |
| 04–10 | Introduce | one open-source toolkit connecting agent workloads, GPU infrastructure and economics | |
| 10–18 | Plan | the Inference Sizer (DeepSeek-V4-Pro on B200: 24 GPUs on 5 nodes) and FleetScope replaying agent traffic on on-prem + neocloud | `inference-sizer/tools/size.mjs`, the pages |
| 18–26 | Verify | predicted vs measured, a regression caught before rollout, canary steps waiting for a person | `aiinfra report --demo` |
| 26–34 | Optimize | 20% of GPU-hours in failed or restarted attempts, $6,914/week from capping retries, $0.46 per resolved task | `aiinfra demo`, `aiinfra report --demo` |
| 34–40 | Agent-native | seven tools, MCP (20 tools), seven Agent Skills, human approval | the repository |
| 40–45 | Call to action | open source, `npx aiinfra-tools demo`, the repository | |

```bash
cd video
npm install
npm run studio                                   # preview and edit in the browser
node scripts/render-scenes.mjs --github          # landscape, with music, plus the under-10 MB copy
node scripts/render-scenes.mjs --format linkedin # the 4:5 cut, with music
```

### What's new in 0.5.2 (56 s)

A second cut that opens with what it does for you (find the waste, identify the fix, validate the impact), says what
AIInfraTools is and that it builds on the tools you already run (what it reads from and hands off to), then covers assess, suggest, the places a suggestion appears (Claude Code,
pull requests, LiteLLM, Grafana, Slack/Lark, Langfuse), dry runs and gates, the Sizer and FleetScope cards, what keeps it current (the weekly checks), and
deploying anywhere. Scenes are in `src/highlights.tsx`, their order and lengths in `src/highlights-index.mjs`, and the
compositions are `Highlights`, `HighlightsLinkedIn`, `H01-…` and `HL01-…`. The workload figures are the synthetic demo
(`aiinfra assess --demo`, `aiinfra suggest --demo`) at v0.5.2, and the video says so on screen.

```
node scripts/render-scenes.mjs --video highlights --github           # out/aiinfratools-0.5.2.mp4 and -github.mp4
node scripts/render-scenes.mjs --video highlights --format linkedin  # out/aiinfratools-0.5.2-linkedin.mp4
node scripts/render-scenes.mjs --video highlights --stills           # each scene's busiest frame, to check layout
```

### What's new in 0.6 (79 s)

About the gap between the sites of a hybrid fleet: each engine and the gateway optimize inside their own box, and
nobody plans across on-prem, neoclouds, cloud regions and API providers. It opens with that, says what AIInfraTools
is, draws the gap, then walks through spillover, data residency, failure domains, cold starts, config drift and the
Hybrid Path Doctor, the settings inside each site (speculative decoding, KV tiers, LoRA, MIG, carbon-aware batch), and
the hybrid lab's predicted-against-measured results, including the bug it caught. Scenes are in `src/release06.tsx`,
their order and lengths in `src/release06-index.mjs`, and the compositions are `Release06`, `Release06LinkedIn`,
`R01-…` and `RL01-…`. Every figure comes from running the commands at v0.6.0 on their bundled examples, and the lab's
from its CI run on main; a line on screen says which.

```
node scripts/render-scenes.mjs --video release06 --github           # out/aiinfratools-0.6.0.mp4 and -github.mp4
node scripts/render-scenes.mjs --video release06 --format linkedin  # out/aiinfratools-0.6.0-linkedin.mp4
node scripts/render-scenes.mjs --video release06 --stills           # each scene's busiest frame, to check layout
```

### What's new in 0.7 (73 s)

About the fleet's data joining up. The same GPU is a node and index in DCGM, a UUID in NVSentinel, a PCI address in
kernel logs, a pod in Kubernetes and a pool and tenants in llm-d. It opens on those five names around one GPU (drawn
in full on frame 0, the thumbnail) and joins them, asks what to do when that GPU fails, says what AIInfraTools is,
then shows Kubernetes DRA, llm-d
multi-tenant QoS and `fleetops impact` (from one GPU to the pools, tenants and the safe move), the upgrade checks
(vLLM 0.34, SGLang 1.0, dashboards that exporter renames broke), governance across the hybrid fleet, the rest of
0.7, and the test count. Scenes are in `src/release07.tsx`, their order and lengths in `src/release07-index.mjs`,
and the compositions are `Release07`, `Release07LinkedIn`, `V01-…` and `VL01-…`. Every figure comes from running the
commands at v0.7.0 on their bundled examples and test fixtures; a line on screen says which.

```
node scripts/render-scenes.mjs --video release07 --github           # out/aiinfratools-0.7.0.mp4 and -github.mp4
node scripts/render-scenes.mjs --video release07 --format linkedin  # out/aiinfratools-0.7.0-linkedin.mp4
node scripts/render-scenes.mjs --video release07 --stills           # each scene's busiest frame, to check layout
```

### AIInfraTools 0.8 (76.5 s)

A promo of the whole toolkit at v0.8.1, not only what changed. It opens on one inference fleet across six chip vendors
and four kinds of site (drawn in full on frame 0, the thumbnail) and joins it into one view, says what AIInfraTools is,
then shows what sets it apart: the loop on a real week of the 552-machine Philly cluster (`aiinfra demo`), one trace
replayed on every vendor's chip (`fleetscope vendors`), agent economics (`aiinfra assess --demo`), the Hybrid Inference
Review (`aiinfra review --demo`), proof of the hardware (a ClusterProof contract and `gpu-health accept`), what makes it
ready for a security review, the MCP tools and Agent Skills, and the test count. Scenes are in `src/release08.tsx`, their
order and lengths in `src/release08-index.mjs`, and the compositions are `Release08`, `Release08LinkedIn`, `E01-…` and
`EL01-…`. Every figure comes from running the commands at v0.8.1 on their bundled examples, test fixtures and the
public Philly trace; a line on screen says which.

```
node scripts/render-scenes.mjs --video release08 --github           # out/aiinfratools-0.8.1.mp4 and -github.mp4
node scripts/render-scenes.mjs --video release08 --format linkedin  # out/aiinfratools-0.8.1-linkedin.mp4
node scripts/render-scenes.mjs --video release08 --stills           # each scene's busiest frame, to check layout
```

`scripts/screenshots.py` also takes the screenshots this cut uses (`sizer-suggest*.jpg`, `fleetscope-try*.jpg`).

Each scene renders to its own file and the files are joined without re-encoding, so a change re-renders only that
scene: `--only Verify`. `--stills` renders each scene's busiest frame to `out/stills/` for a quick look. On a machine
where Remotion can't download its headless Chrome, pass `--browser /path/to/chrome` (or set `REMOTION_BROWSER`).

**Music.** [scripts/make-music.py](scripts/make-music.py) synthesizes a light track (pads, a plucked arpeggio, soft
bass; 100 BPM) to the video's length, so there is nothing to license or credit. The render levels it to −16 LUFS and
fades it out with the picture. To use a track of your own instead, pass `--music FILE`; `--no-music` leaves it silent.

Scene order and lengths are in [src/scenes-index.mjs](src/scenes-index.mjs); colours and fonts in
[src/theme.ts](src/theme.ts). The screenshots in `public/` come from the tools' built pages
([scripts/screenshots.py](scripts/screenshots.py)). Fonts are Inter and JetBrains Mono (SIL OFL), from npm.

Remotion is free for individuals and companies of up to three people; larger companies need a
[company license](https://www.remotion.dev/license) to render with it.
