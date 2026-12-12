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

### The pitch videos (about 2 minutes each)

Everything AIInfraTools does, not just one release, cut three ways from the same product scenes in `src/pitch.tsx`
(order and lengths in `src/pitch-index.mjs`). Each cut opens with its own hook (fully drawn on frame 0, the
thumbnail) and ends with its own call to action. Landscape only (1920×1080).

| Cut | For | Length | Story |
| --- | --- | --- | --- |
| `out/aiinfratools-pitch-infra.mp4` (`PitchInfra`, `PI01-…`) | platform, SRE and FinOps teams who run GPU and inference fleets | 123 s | the pain → what it is → the loop → observe and ask, diagnose, simulate, upgrade checks, approve and optimize, verify, account → agents → deploy → just landed → `npx aiinfra-tools demo` |
| `out/aiinfratools-pitch-leaders.mp4` (`PitchLeaders`, `PL01-…`) | heads of AI infrastructure and buyers | 116 s | the money and who signs off → what it is → what it finds, priced → the loop → diagnose, simulate, approve → govern → account → deploy → proof → just landed → a read-only pilot |
| `out/aiinfratools-pitch-investors.mp4` (`PitchInvestors`, `PV01-…`) | investors | 115 s | every company is an inference operator → why now → what it is → the loop → observe, simulate, govern, agents, deploy → proof → why it wins → just landed → the open operations layer |

Every figure comes from running the tools on main on Dec 12, 2026: `aiinfra demo` (a real week of the Philly GPU
cluster), `aiinfra report --demo` and `aiinfra suggest --demo` (a synthetic agent workload), and the bundled example
fleets of `fleetops nvsentinel-coverage` and `aiinfra inference dynamo-preflight`. Counts (185 commands, 52 MCP tools,
9 Agent Skills, 1,100+ tests, 9 releases, 6 accelerator families) are the repository's own; a line on screen says where
each number comes from. The "just landed" scene names the last two pull requests merged that day (#186, #187): update
it, and the counts, before rendering again. Screenshots of Infrascry, the deploy page and the Path Doctor come from
`python3 scripts/screenshots.py --pitch`.

```
node scripts/render-scenes.mjs --video pitch-infra       # out/aiinfratools-pitch-infra.mp4
node scripts/render-scenes.mjs --video pitch-leaders     # out/aiinfratools-pitch-leaders.mp4
node scripts/render-scenes.mjs --video pitch-investors   # out/aiinfratools-pitch-investors.mp4
node scripts/render-scenes.mjs --video pitch-infra --stills   # each scene's busiest frame, to check layout
```

### The how-to tour (3:08)

How to use AIInfraTools, step by step: the Intelligence Studio first, then one task per tool, each as numbered steps on
the left with the page or terminal doing that step on the right. `out/aiinfratools-tour.mp4` (composition `Tour`,
scenes `T01-…`, landscape only). Scenes are in `src/tour.tsx`, their order and lengths in `src/tour-index.mjs`.

| Time | How to | Steps |
| --- | --- | --- |
| 00–06 | Intro | |
| 06–47 | use the Intelligence Studio | open Home → click the evidence behind the first action → read the faults and the pods on that GPU → open the Fleet map → ask a question in Investigate → check the chart and the queries it ran |
| 47–62 | size a model for your latency targets (Inference Sizer) | open it → pick model and GPU → enter traffic → read GPUs, nodes, cost → what fits |
| 62–77 | test a plan before you buy it (FleetScope) | pick a template → play → read the first breach → see where it broke → ask a what-if |
| 77–91 | find why a cross-site request was slow (Hybrid Path Doctor) | export or try the sample → drop it on the page → which attempt cost the time → what evidence is missing |
| 91–104 | catch a failing GPU before it fails a job (gpu-health) | analyze → read who is suspect → approve the fix |
| 104–117 | find the root cause of a failure spike (fleetops) | load telemetry → find the spikes and the cause → check nothing is blind |
| 117–131 | plan for a site going down (inference-ops) | describe the fleet → what each failure leaves short → price the overflow → preflight the next upgrade |
| 131–144 | charge back GPU-hours (gpu-ledger) | import usage → report → insights |
| 144–157 | cut your agent's token bill (harness-ledger) | assess → advise → dry-run the best combination |
| 157–171 | install it on your fleet (Deploy) | scan → hub or site → where it runs → copy the command → doctor |
| 171–182 | give your agent the tools (MCP) | add the server → ask → approve yourself |
| 182–188 | Where to start | |

The Studio and the browser tools are their real pages (`python3 scripts/screenshots.py --tour` and `--pitch`, plus
the Sizer and FleetScope screenshots), with a cursor, clicks and highlights at the elements' real positions; retake
the screenshots and check the coordinates in `src/tour.tsx` when a page's layout changes. Terminal output is each
command's real output on the bundled data, trimmed; the agent turn is illustrative, with the demo fleet's real answer.
A line on screen says which data is synthetic.

```
node scripts/render-scenes.mjs --video tour            # out/aiinfratools-tour.mp4
node scripts/render-scenes.mjs --video tour --stills   # each scene's busiest frame
```
