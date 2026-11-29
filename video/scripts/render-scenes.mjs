#!/usr/bin/env node
// Renders the promo one scene at a time (one H.264 file per scene, same size, rate and encoder settings), then joins
// them without re-encoding:  node scripts/render-scenes.mjs [--only Sizer,Verify] [--stills] [--browser PATH]
//   out/scenes/NN-Id.mp4 → out/aiinfratools-promo.mp4.  --stills renders the busiest frame of each scene to out/stills/.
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
const OUT = path.join(ROOT, 'out');

const serveUrl = await bundle({ entryPoint: path.join(ROOT, 'src/index.ts') });
const { SCENES } = await import('../src/scenes-index.mjs');

if (process.argv.includes('--stills')) {
  fs.mkdirSync(path.join(OUT, 'stills'), { recursive: true });
  for (const [i, s] of SCENES.entries()) {
    if (only.length && !only.includes(s.id)) continue;
    const id = `S${String(i + 1).padStart(2, '0')}-${s.id}`;
    const composition = await selectComposition({ serveUrl, id, browserExecutable });
    const frame = s.busiest ?? Math.floor(s.frames * 0.75);
    await renderStill({ composition, serveUrl, output: path.join(OUT, 'stills', `${id}.png`), frame, browserExecutable });
    console.log(`still ${id} @ ${frame}`);
  }
  process.exit(0);
}

fs.mkdirSync(path.join(OUT, 'scenes'), { recursive: true });
const files = [];
for (const [i, s] of SCENES.entries()) {
  const id = `S${String(i + 1).padStart(2, '0')}-${s.id}`, file = path.join(OUT, 'scenes', `${id}.mp4`);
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
const list = path.join(OUT, 'scenes', 'list.txt');
fs.writeFileSync(list, files.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
const out = path.join(OUT, 'aiinfratools-promo.mp4'), part = out.replace(/\.mp4$/, '.part.mp4');
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', part], { stdio: 'inherit' });
fs.renameSync(part, out);
console.log(`joined ${files.length} scenes → ${path.relative(process.cwd(), out)}`);
