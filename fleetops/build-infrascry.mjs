// Builds dist/infrascry/index.html: Infrascry, the query page, as one self-contained page for the Pages site. The
// engine is the same code the CLI and `fleetops serve` run (src/query/*.mjs and what they import), bundled into the
// page with the demo fleet (examples/query/fleet.json) and a store in memory. The UI is the server's page
// (src/query/page.mjs) in its hosted mode: the demo fleet runs in the browser, or Connect calls your own fleetops.
// Nothing is fetched at run time in Demo mode; Connect fetches only the server the person types in.
//
//   node build-infrascry.mjs           write dist/infrascry/index.html
//   node build-infrascry.mjs --check   fail if dist/infrascry/index.html is out of date (CI)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pageHtml } from './src/query/page.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const OUT = path.join(here, 'dist/infrascry/index.html');

// In dependency order: each module may import only from the ones above it.
export const MODULES = [
  'src/schema.mjs',
  'src/identity.mjs',
  'src/lifecycle.mjs',
  'src/memstore.mjs',
  'src/query/catalog.mjs',
  'src/query/parse.mjs',
  'src/query/follow.mjs',
  'src/query/scope.mjs',
  'src/query/analyze.mjs',
  'src/query/engine.mjs',
  'src/query/saved.mjs',
  'src/query/answer.mjs',
  'src/query/ask.mjs',
  'src/query/handle.mjs',
  'src/query/load.mjs',
  'src/query/snapshot.mjs',
];

// The page fetches nothing in Demo mode; Connect may call an https server, or one on this machine over http
// (browsers treat localhost as secure). No other request, no frame, no form.
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https: http://localhost:* http://127.0.0.1:*; img-src data:; base-uri 'none'; form-action 'none'";

// ES modules → one script: each module in a closure returning its exports; `import { a, b as c }` and `import * as X`
// from a module above become bindings to that closure's result.
export function bundle() {
  const vars = new Map(), parts = [];
  MODULES.forEach((rel, i) => {
    const file = path.join(here, rel), exported = [];
    const body = fs.readFileSync(file, 'utf8').split('\n').map((line, n) => {
      const named = line.match(/^import \{([^}]+)\} from '([^']+)';\s*$/), ns = line.match(/^import \* as ([A-Za-z_$][\w$]*) from '([^']+)';\s*$/);
      const m = named || ns;
      if (m) {
        const from = vars.get(path.resolve(path.dirname(file), m[2]));
        if (!from) throw new Error(`${rel}:${n + 1}: cannot bundle an import from ${m[2]} (not above it in MODULES)`);
        return named ? `const {${named[1].replace(/\s+as\s+/g, ': ')}} = ${from};` : `const ${ns[1]} = ${from};`;
      }
      if (/^import\b/.test(line)) throw new Error(`${rel}:${n + 1}: only single-line named or namespace imports can be bundled`);
      const exp = line.match(/^export (async function\*?|function\*?|const|let|class) ([A-Za-z_$][\w$]*)/);
      if (exp) { exported.push(exp[2]); return line.slice('export '.length); }
      if (/^export\b/.test(line)) throw new Error(`${rel}:${n + 1}: only exported functions, classes and bindings can be bundled`);
      return line;
    }).join('\n');
    const v = `__m${i}`;
    vars.set(file, v);
    parts.push(`// fleetops/${rel}\nconst ${v} = (() => {\n${body}\nreturn { ${exported.join(', ')} };\n})();`);
  });
  const mod = rel => vars.get(path.join(here, rel));
  const fleet = JSON.parse(fs.readFileSync(path.join(here, 'examples/query/fleet.json'), 'utf8'));
  const data = JSON.stringify(fleet.records).replace(/</g, '\\u003c');
  return `(() => {
${parts.join('\n')}
// the demo fleet (examples/query/fleet.json) in a store in memory, and the query routes answered on it
const store = new ${mod('src/memstore.mjs')}.MemStore();
${mod('src/query/load.mjs')}.loadRecords(store, ${data});
let offline = null;
window.InfrascryEngine = {
  loadSnapshot(snapshot) {
    const records = ${mod('src/query/snapshot.mjs')}.snapshotRecords(snapshot);
    const next = new ${mod('src/memstore.mjs')}.MemStore();
    const counts = ${mod('src/query/load.mjs')}.loadRecords(next, records);
    offline = next;
    return counts;
  },
  clearSnapshot() { offline = null; },
  call(method, url, text, local = false) {
    if (local && !offline) throw new Error('Open a snapshot first.');
    return ${mod('src/query/handle.mjs')}.answer(local ? offline : store, method, url, text, { hideStore: true }) || { status: 404, type: 'text/plain', body: 'not found' }; },
};
})();`;
}

export function build() {
  const engine = bundle();
  if (/<\/script/i.test(engine)) throw new Error('the bundled engine contains a closing script tag');
  return pageHtml({ hosted: true, csp: CSP, scripts: [engine] });
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = build();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== out) { console.error('dist/infrascry/index.html is out of date: run npm run build in fleetops/'); process.exit(1); }
    console.log('dist/infrascry/index.html is up to date');
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, out);
    console.log(`dist/infrascry/index.html written (${(out.length / 1024).toFixed(0)} KB)`);
  }
}
