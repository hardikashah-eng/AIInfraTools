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
  'studio/index.html': 'fleetops/dist/studio/index.html',
  'studio/decide/index.html': 'fleetops/dist/studio/decide/index.html',
  'deploy/index.html': 'site/deploy/index.html',
  'img/sizer.png': 'inference-sizer/docs/img/overview.png',
  'img/what-fits.png': 'inference-sizer/docs/img/what-fits.png',
  'img/fleetscope.png': 'fleetscope/docs/img/editor.png',
  'img/path-doctor.png': 'hybrid-tracing/docs/img/path-doctor.png',
  'img/infrascry.png': 'fleetops/docs/img/infrascry.png',
};

// Tool pages that carry the side menu, and the menu id of each.
export const TOOL_PAGES = { 'studio/index.html': 'studio', 'studio/decide/index.html': 'decide', 'sizer/index.html': 'sizer', 'fleetscope/index.html': 'fleetscope', 'pathdoctor/index.html': 'pathdoctor', 'infrascry/index.html': 'infrascry', 'deploy/index.html': 'deploy' };

// <script data-inline="PATH"></script> → the module at PATH as a classic inline script. The module must have no
// imports and export only top-level const and function declarations (site/deploy/options.mjs is written that way), so
// the page and the tests run the same code and the page needs no module loader (file:// pages cannot load modules).
export function inlineModules(html) {
  return html.replace(/<script data-inline="([^"]+)"><\/script>/g, (_, rel) => {
    if (!/^site\/[\w/.-]+\.mjs$/.test(rel) || rel.includes('..')) throw new Error(`data-inline: ${rel} is not a module under site/`);
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (/^\s*import\b/m.test(src) || /<\/script/i.test(src)) throw new Error(`${rel}: an inlined module has no imports and no closing script tag`);
    const body = src.replace(/^export (const|function|let) /gm, '$1 ');
    if (/^\s*export\b/m.test(body)) throw new Error(`${rel}: only export const|function|let declarations can be inlined`);
    return `<script>\n${body}</script>`;
  });
}

// root: the path from the page back to the site root ('../' for a tool at the top level, '../../' one level down)
export function withMenu(html, current, root = '../') {
  const menu = fs.readFileSync(path.join(ROOT, 'site/tools-menu.js'), 'utf8');
  if (/<\/script/i.test(menu)) throw new Error('site/tools-menu.js contains a closing script tag');
  const at = html.lastIndexOf('</body>');
  if (at < 0) throw new Error(`no </body> to put the menu before (${current})`);
  return `${html.slice(0, at)}<script data-root="${root}" data-current="${current}">\n${menu}</script>\n${html.slice(at)}`;
}

export function build(out = path.join(ROOT, '_site')) {
  fs.rmSync(out, { recursive: true, force: true });
  for (const [to, from] of Object.entries(PAGES)) {
    const dst = path.join(out, to); fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (TOOL_PAGES[to]) fs.writeFileSync(dst, withMenu(inlineModules(fs.readFileSync(path.join(ROOT, from), 'utf8')), TOOL_PAGES[to], '../'.repeat(to.split('/').length - 1)));
    else fs.copyFileSync(path.join(ROOT, from), dst);
  }
  fs.writeFileSync(path.join(out, '.nojekyll'), '');
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(`site in ${path.relative(process.cwd(), build(process.argv[2] && path.resolve(process.argv[2])))}`);
