// Builds dist/studio/index.html: Intelligence Studio as one self-contained page for the Pages site. It carries the
// same query engine, sample fleet and snapshot loader as Infrascry (build-infrascry.mjs bundle()) and the Studio model
// (src/studio/model.mjs), so Home, Fleet map and Investigate are computed in the browser from the routes the CLI,
// `fleetops serve` and agents use. With a source chosen in the page, the same views come from your own fleetops
// (live or history, fetched only from the server you type in) or from a snapshot file read in the browser.
//
//   node build-studio.mjs           write dist/studio/index.html
//   node build-studio.mjs --check   fail if dist/studio/index.html is out of date (the fleetops tests check this too)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundle } from './build-infrascry.mjs';
import { studioHtml, CSP } from './src/studio/page.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.join(here, 'dist/studio/index.html');
export const MODEL = path.join(here, 'src/studio/model.mjs');

// the model module → window.StudioModel. It has no imports and exports only functions and consts.
export function modelScript() {
  const src = fs.readFileSync(MODEL, 'utf8'), names = [];
  if (/^import\b/m.test(src)) throw new Error('src/studio/model.mjs: the bundled model has no imports');
  const body = src.split('\n').map((line, n) => {
    const m = line.match(/^export (async function|function|const) ([A-Za-z_$][\w$]*)/);
    if (m) { names.push(m[2]); return line.slice('export '.length); }
    if (/^export\b/.test(line)) throw new Error(`src/studio/model.mjs:${n + 1}: only exported functions and consts can be bundled`);
    return line;
  }).join('\n');
  return `window.StudioModel = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();`;
}

export function build() {
  return studioHtml({ csp: CSP, scripts: [bundle(), modelScript()] });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = build();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== out) { console.error('dist/studio/index.html is out of date: run npm run build in fleetops/'); process.exit(1); }
    console.log('dist/studio/index.html is up to date');
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, out);
    console.log(`dist/studio/index.html written (${(out.length / 1024).toFixed(0)} KB)`);
  }
}
