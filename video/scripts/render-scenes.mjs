#!/usr/bin/env node
// Renders the promo one scene at a time (one H.264 file per scene, same size, rate and encoder settings), then joins
// them without re-encoding, and adds the music:
//   node scripts/render-scenes.mjs [--video promo|highlights] [--format landscape|linkedin] [--only Sizer,Verify]
//                                  [--stills] [--no-music] [--music FILE] [--github] [--browser PATH]
//   landscape: out/scenes/S01-Hook.mp4 … → out/aiinfratools-promo.mp4 (1920×1080)
//   linkedin:  out/scenes/L01-Hook.mp4 … → out/aiinfratools-promo-linkedin.mp4 (1080×1350, 4:5)
//   --video highlights: "What's new in 0.5.2" (src/highlights.tsx): H01-… / HL01-… → out/aiinfratools-0.5.2[-linkedin].mp4
//   --video release06: "What's new in 0.6" (src/release06.tsx): R01-… / RL01-… → out/aiinfratools-0.6.0[-linkedin].mp4
//   --video release07: "What's new in 0.7" (src/release07.tsx): V01-… / VL01-… → out/aiinfratools-0.7.0[-linkedin].mp4
//   --video pitch-infra | pitch-leaders | pitch-investors: the pitch videos (src/pitch.tsx), landscape only:
//     PI01-… / PL01-… / PV01-… → out/aiinfratools-pitch-{infra,leaders,investors}.mp4
//   --video tour: the product tour (src/tour.tsx), the Intelligence Studio walkthrough and every tool, landscape only:
//     T01-… → out/aiinfratools-tour.mp4
// Music: scripts/make-music.py's track made to the video's length (or --music FILE, e.g. a track you licensed), levelled
// to −16 LUFS, AAC 48 kHz; the picture is copied, not re-encoded. --github also writes a copy under 10 MB (GitHub's
// limit for a video in a README on a free plan). --stills renders the busiest frame of each scene to out/stills/.
// A changed scene re-renders alone (--only), and the join takes seconds.
import { bundle } from '@remotion/bundler';
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const only = arg('--only', '').split(',').filter(Boolean);
const browserExecutable = arg('--browser', process.env.REMOTION_BROWSER || null);
const FORMAT = arg('--format', 'landscape');
if (!['landscape', 'linkedin'].includes(FORMAT)) { console.error('--format landscape or linkedin'); process.exit(2); }
const VIDEO = arg('--video', 'promo');
const VIDEOS = {
  promo: { prefix: '', base: 'S', name: 'aiinfratools-promo', index: '../src/scenes-index.mjs' },
  highlights: { prefix: 'H', base: '', name: 'aiinfratools-0.5.2', index: '../src/highlights-index.mjs' },
  release06: { prefix: 'R', base: '', name: 'aiinfratools-0.6.0', index: '../src/release06-index.mjs' },
  release07: { prefix: 'V', base: '', name: 'aiinfratools-0.7.0', index: '../src/release07-index.mjs' },
  'pitch-infra': { prefix: 'PI', base: '', name: 'aiinfratools-pitch-infra', index: '../src/pitch-index.mjs', list: 'INFRA', landscapeOnly: true },
  'pitch-leaders': { prefix: 'PL', base: '', name: 'aiinfratools-pitch-leaders', index: '../src/pitch-index.mjs', list: 'LEADERS', landscapeOnly: true },
  'pitch-investors': { prefix: 'PV', base: '', name: 'aiinfratools-pitch-investors', index: '../src/pitch-index.mjs', list: 'INVESTORS', landscapeOnly: true },
  tour: { prefix: 'T', base: '', name: 'aiinfratools-tour', index: '../src/tour-index.mjs', landscapeOnly: true },
};
if (!VIDEOS[VIDEO]) { console.error(`--video ${Object.keys(VIDEOS).join(' | ')}`); process.exit(2); }
const V = VIDEOS[VIDEO];
if (V.landscapeOnly && FORMAT !== 'landscape') { console.error(`--video ${VIDEO} is landscape only`); process.exit(2); }
const PREFIX = V.prefix + (FORMAT === 'linkedin' ? 'L' : V.base), LEN = s => (FORMAT === 'linkedin' ? s.li : s.frames);
const NAME = V.name + (FORMAT === 'linkedin' ? '-linkedin' : '');
const ff = (...a) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...a], { stdio: 'inherit' });
const OUT = path.join(ROOT, 'out');

const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'src/index.ts') });
const SCENES = (await import(V.index))[V.list || 'SCENES'];

if (process.argv.includes('--stills')) {
  fs.mkdirSync(path.join(OUT, 'stills'), { recursive: true });
  for (const [i, s] of SCENES.entries()) {
    if (only.length && !only.includes(s.id)) continue;
    const id = `${PREFIX}${String(i + 1).padStart(2, '0')}-${s.id}`;
    const composition = await selectComposition({ serveUrl, id, browserExecutable });
    const frame = Math.min(s.busiest ?? Math.floor(LEN(s) * 0.75), LEN(s) - 16);
    await renderStill({ composition, serveUrl, output: path.join(OUT, 'stills', `${id}.png`), frame, browserExecutable });
    console.log(`still ${id} @ ${frame}`);
  }
  process.exit(0);
}

fs.mkdirSync(path.join(OUT, 'scenes'), { recursive: true });
const files = [];
for (const [i, s] of SCENES.entries()) {
  const id = `${PREFIX}${String(i + 1).padStart(2, '0')}-${s.id}`, file = path.join(OUT, 'scenes', `${id}.mp4`);
  files.push(file);
  if (only.length && !only.includes(s.id)) continue;
  const composition = await selectComposition({ serveUrl, id, browserExecutable });
  const tmp = file.replace(/\.mp4$/, '.part.mp4');   // a stopped render never leaves a short file under the real name
  await renderMedia({ composition, serveUrl, codec: 'h264', crf: 18, pixelFormat: 'yuv420p', imageFormat: 'jpeg', jpegQuality: 92, x264Preset: 'veryfast', outputLocation: tmp, browserExecutable });
  fs.renameSync(tmp, file);
  console.log(`rendered ${id}`);
}
const missing = files.filter(f => !fs.existsSync(f));
if (missing.length) { console.error(`not rendered yet: ${missing.map(f => path.basename(f)).join(', ')}`); process.exit(1); }
const list = path.join(OUT, 'scenes', `list-${VIDEO}-${FORMAT}.txt`);
fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
const silent = path.join(OUT, `${NAME}.silent.mp4`), out = path.join(OUT, `${NAME}.mp4`), part = out.replace(/\.mp4$/, '.part.mp4');
ff('-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', silent);
const seconds = SCENES.reduce((n, s) => n + LEN(s), 0) / 30;
if (process.argv.includes('--no-music')) fs.renameSync(silent, out);
else {
  let music = arg('--music', '');
  if (!music) {
    music = path.join(OUT, `music-${seconds.toFixed(1)}s.wav`);
    if (!fs.existsSync(music)) execFileSync('python3', [path.join(ROOT, 'scripts/make-music.py'), '--seconds', String(seconds), '--out', music], { stdio: 'inherit' });
  }
  // the picture copied as is; the music levelled and trimmed to the picture, with a short fade at the end
  ff('-i', silent, '-i', music, '-map', '0:v', '-map', '1:a', '-c:v', 'copy',
    '-af', `loudnorm=I=-16:TP=-1.5:LRA=11,afade=t=out:st=${(seconds - 2).toFixed(2)}:d=2,aresample=48000`,
    '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', part);
  fs.renameSync(part, out); fs.rmSync(silent);
}
console.log(`joined ${files.length} scenes → ${path.relative(process.cwd(), out)} (${seconds.toFixed(1)} s)`);

if (process.argv.includes('--github')) {
  // GitHub plays a video dropped into a README when it is under 10 MB (free plans): same picture, smaller bitrate
  const gh = path.join(OUT, `${NAME}-github.mp4`), ghPart = gh.replace(/\.mp4$/, '.part.mp4');
  for (const crf of [26, 29, 32]) {
    ff('-i', out, '-c:v', 'libx264', '-preset', 'slow', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-movflags', '+faststart', ghPart);
    if (fs.statSync(ghPart).size < 9.5e6) break;
  }
  fs.renameSync(ghPart, gh);
  console.log(`GitHub copy → ${path.relative(process.cwd(), gh)} (${(fs.statSync(gh).size / 1e6).toFixed(1)} MB)`);
}
