# AIInfraTools promo video

A 65-second, 1920×1080, 30 fps video made with [Remotion](https://www.remotion.dev) (React). It walks the plan →
verify → account loop, deploy anywhere (0.4.0) and the MCP server. Every figure on screen comes from running the tools
in this repository; each scene's comment in [src/scenes.tsx](src/scenes.tsx) names the command.

```bash
cd video
npm install
npm run studio            # preview and edit in the browser
npm run render:scenes     # out/scenes/*.mp4, joined into out/aiinfratools-promo.mp4
npm run render            # or the whole thing in one pass
```

`render:scenes` renders each scene to its own file and joins them without re-encoding, so a change to one scene
re-renders only that one: `node scripts/render-scenes.mjs --only Verify`. `--stills` renders each scene's busiest frame
to `out/stills/` for a quick look. On a machine where Remotion can't download its headless Chrome, pass
`--browser /path/to/chrome` (or set `REMOTION_BROWSER`).

| Scene | Seconds | What it shows | Figures from |
| --- | --- | --- | --- |
| Hook | 4 | the three questions | |
| Title | 4 | name, plan → verify → account | |
| Loop | 6 | which tool does what | |
| Sizer | 7 | DeepSeek-V4-Pro on B200: 24 GPUs, 5 nodes; Kimi K3 on one Vera Rubin rack | `inference-sizer/tools/size.mjs` |
| FleetScope | 7 | hybrid on-prem + neocloud replay, the first bottleneck | the page, "Hybrid chat burst" |
| Verify | 7 | predicted vs measured, roll back; canary steps wait for a person | `aiinfra report --demo` |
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
