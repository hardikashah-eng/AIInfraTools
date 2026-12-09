// Builds dist/index.html: Hybrid Path Doctor as one self-contained page. The analysis is the same code the CLI runs
// (src/path-report.mjs and the modules it imports), bundled into the page, plus the synthetic examples and the UI.
// Nothing is fetched at run time, and the page's Content-Security-Policy blocks network requests.
//
//   node build.mjs           write dist/index.html
//   node build.mjs --check   fail if dist/index.html is out of date (CI)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');

// In dependency order: each module may import only from the ones above it.
const MODULES = [
  'fleetops/src/adapters/fabric.mjs',
  'hybrid-tracing/src/path-kv.mjs',
  'hybrid-tracing/src/path-kv-curves.mjs',
  'hybrid-tracing/src/path-diagnose.mjs',
  'hybrid-tracing/src/path-litellm.mjs',
  'hybrid-tracing/src/path-fabric.mjs',
  'hybrid-tracing/src/path-processing.mjs',
  'hybrid-tracing/src/path-fallback.mjs',
  'hybrid-tracing/src/path-network.mjs',
  'hybrid-tracing/src/path-storage.mjs',
  'hybrid-tracing/src/path-report.mjs',
];

// The browser has no node:util. The importer compares JSON-parsed spans, for which plain structural equality is exact.
const SHIMS = {
  'node:util': `(() => {
  const isDeepStrictEqual = (a, b) => {
    if (Object.is(a, b)) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
    if (Array.isArray(a) !== Array.isArray(b) || Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => Object.prototype.hasOwnProperty.call(b, k) && isDeepStrictEqual(a[k], b[k]));
  };
  return { isDeepStrictEqual };
})()`,
};

function bundle() {
  const vars = new Map(), parts = [];
  for (const [name, code] of Object.entries(SHIMS)) { vars.set(name, `__shim${vars.size}`); parts.push(`const ${vars.get(name)} = ${code};`); }
  MODULES.forEach((rel, i) => {
    const file = path.join(repo, rel), exported = [];
    const body = fs.readFileSync(file, 'utf8').split('\n').map((line, n) => {
      const imp = line.match(/^import \{([^}]+)\} from '([^']+)';\s*$/);
      if (imp) {
        const from = imp[2].startsWith('node:') ? vars.get(imp[2]) : vars.get(path.resolve(path.dirname(file), imp[2]));
        if (!from) throw new Error(`${rel}:${n + 1}: cannot bundle an import from ${imp[2]}`);
        return `const {${imp[1].replace(/\s+as\s+/g, ': ')}} = ${from};`;
      }
      if (/^import\b/.test(line)) throw new Error(`${rel}:${n + 1}: only single-line named imports can be bundled`);
      const exp = line.match(/^export (async function|function|const|let|class) ([A-Za-z_$][\w$]*)/);
      if (exp) { exported.push(exp[2]); return line.slice('export '.length); }
      if (/^export\b/.test(line)) throw new Error(`${rel}:${n + 1}: only exported functions, classes and bindings can be bundled`);
      return line;
    }).join('\n');
    const v = `__m${i}`;
    vars.set(file, v);
    parts.push(`// ${rel}\nconst ${v} = (() => {\n${body}\nreturn { ${exported.join(', ')} };\n})();`);
  });
  return `(() => {\n${parts.join('\n')}\nwindow.PathDoctor = ${vars.get(path.join(repo, MODULES.at(-1)))};\n})();`;
}

function examples() {
  const read = f => JSON.parse(fs.readFileSync(path.join(here, 'examples', f), 'utf8'));
  const incident = read('path-evidence.json');
  // The teaching fixture has a single KV pair. Use the real default floor (100 pairs) so the page shows a withheld
  // placement decision rather than presenting one pair as a verdict.
  delete incident.kv.options.minPairs;
  return JSON.stringify({ incident, litellm: read('litellm-v2-trace.json'), sites: read('litellm-sites.json'), network: read('path-network-storage.json') });
}

export function build() {
  const parts = { '/*ENGINE*/': bundle(), '/*EXAMPLES*/': `window.PathDoctorExamples = ${examples()};`, '/*UI*/': fs.readFileSync(path.join(here, 'web/ui.js'), 'utf8') };
  let out = fs.readFileSync(path.join(here, 'web/index.src.html'), 'utf8');
  for (const [marker, code] of Object.entries(parts)) {
    if (!out.includes(marker)) throw new Error(`Marker ${marker} missing from web/index.src.html`);
    if (/<\/script/i.test(code)) throw new Error(`Inlined code for ${marker} contains a closing script tag`);
    out = out.replace(marker, () => code);
  }
  return out;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = build(), dst = path.join(here, 'dist/index.html');
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(dst) ? fs.readFileSync(dst, 'utf8') : '';
    if (current !== out) { console.error('dist/index.html is out of date: run node build.mjs in hybrid-tracing/'); process.exit(1); }
    console.log('dist/index.html is up to date');
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, out);
    console.log(`dist/index.html written (${(out.length / 1024).toFixed(0)} KB)`);
  }
}
