#!/usr/bin/env node
// Assembles the GitHub Pages site in _site/ (or the folder given): the landing page, the browser tools as built in
// the repository, and the screenshots the landing page shows. Each tool page gets the shared side menu
// (site/tools-menu.js) inlined here, so the tools' own dist/ pages stay standalone.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PAGES = {
  'index.html': 'site/index.html',
  'sizer/index.html': 'inference-sizer/dist/index.html',
  'fleetscope/index.html': 'fleetscope/dist/index.html',
  'pathdoctor/index.html': 'hybrid-tracing/dist/index.html',
  'infrascry/index.html': 'fleetops/dist/infrascry/index.html',
  'img/sizer.png': 'inference-sizer/docs/img/overview.png',
  'img/what-fits.png': 'inference-sizer/docs/img/what-fits.png',
  'img/fleetscope.png': 'fleetscope/docs/img/editor.png',
  'img/path-doctor.png': 'hybrid-tracing/docs/img/path-doctor.png',
  'img/infrascry.png': 'fleetops/docs/img/infrascry.png',
};

// Tool pages that carry the side menu, and the menu id of each.
export const TOOL_PAGES = { 'sizer/index.html': 'sizer', 'fleetscope/index.html': 'fleetscope', 'pathdoctor/index.html': 'pathdoctor', 'infrascry/index.html': 'infrascry' };

export function withMenu(html, current) {
  const menu = fs.readFileSync(path.join(ROOT, 'site/tools-menu.js'), 'utf8');
  if (/<\/script/i.test(menu)) throw new Error('site/tools-menu.js contains a closing script tag');
  const at = html.lastIndexOf('</body>');
  if (at < 0) throw new Error(`no </body> to put the menu before (${current})`);
  return `${html.slice(0, at)}<script data-root="../" data-current="${current}">\n${menu}</script>\n${html.slice(at)}`;
}

export function build(out = path.join(ROOT, '_site')) {
  fs.rmSync(out, { recursive: true, force: true });
  for (const [to, from] of Object.entries(PAGES)) {
    const dst = path.join(out, to); fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (TOOL_PAGES[to]) fs.writeFileSync(dst, withMenu(fs.readFileSync(path.join(ROOT, from), 'utf8'), TOOL_PAGES[to]));
    else fs.copyFileSync(path.join(ROOT, from), dst);
  }
  fs.writeFileSync(path.join(out, '.nojekyll'), '');
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(`site in ${path.relative(process.cwd(), build(process.argv[2] && path.resolve(process.argv[2])))}`);
