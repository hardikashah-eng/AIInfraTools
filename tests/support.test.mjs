// Getting help and pilots: the issue forms in .github/ISSUE_TEMPLATE follow GitHub's form schema, the links in
// SUPPORT.md and the pilot intake resolve, the forms name the roadmap's offerings and every catalog vendor and tool,
// and none of it ships in the npm package.
//
// GitHub only checks a form when someone opens the issue chooser, so these rules are checked here. Sources:
// https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-issue-forms
// https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-githubs-form-schema
// https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/common-validation-errors-when-creating-issue-forms
// The YAML is read with gpu-health's YAML subset, so the forms keep to plain block maps, lists and | blocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../gpu-health/src/yaml.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, '.github', 'ISSUE_TEMPLATE');
const REPO = 'https://github.com/hardikashah-eng/AIInfraTools/';
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const forms = fs.readdirSync(DIR).filter(f => /\.ya?ml$/.test(f) && !/^config\.ya?ml$/.test(f)).sort();
const form = f => parseYaml(fs.readFileSync(path.join(DIR, f), 'utf8'));

const TOP = new Set(['name', 'description', 'title', 'body', 'assignees', 'labels', 'projects', 'type']);
const ATTRS = {
  markdown: ['value'],
  textarea: ['label', 'description', 'placeholder', 'value', 'render'],
  input: ['label', 'description', 'placeholder', 'value'],
  dropdown: ['label', 'description', 'multiple', 'options', 'default'],
  checkboxes: ['label', 'description', 'options'],
};
const VALIDATIONS = { textarea: ['required', 'min_length'], input: ['required', 'min_length'], dropdown: ['required'], checkboxes: ['required'] };
// YAML 1.1 reads these as booleans; GitHub refuses them where a string is meant unless they are quoted
const BOOLISH = /^(y|yes|n|no|true|false|on|off)$/i;
const str = v => typeof v === 'string' && v.trim() !== '';
// "Similar labels may be processed into identical references": compare labels the strict way
const ref = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Every rule a parsed issue form breaks, as readable strings (empty when it is valid). */
function formErrors(f, source = '') {
  const e = [];
  if (!f || typeof f !== 'object' || Array.isArray(f)) return ['the form is not a map'];
  for (const k of Object.keys(f)) if (!TOP.has(k)) e.push(`top-level key ${k} is not permitted`);
  for (const k of ['name', 'description']) if (!str(f[k])) e.push(`top-level ${k} must be a non-empty string`);
  if (f.title !== undefined && !str(f.title)) e.push('title must be a non-empty string');
  if (f.labels !== undefined && !(Array.isArray(f.labels) ? f.labels.every(str) : str(f.labels))) e.push('labels must be strings');
  if (!Array.isArray(f.body) || !f.body.length) return [...e, 'body must be a non-empty list'];
  const ids = new Set(), labels = new Set();
  const label = (l, where) => { if (labels.has(ref(l))) e.push(`${where}: label "${l}" repeats another label`); labels.add(ref(l)); };
  f.body.forEach((b, i) => {
    const at = `body[${i}]`;
    if (!b || typeof b !== 'object') return e.push(`${at} is not a map`);
    for (const k of Object.keys(b)) if (!['type', 'id', 'attributes', 'validations'].includes(k)) e.push(`${at}: key ${k} is not permitted`);
    const allowed = ATTRS[b.type];
    if (!allowed) return e.push(`${at}: type ${b.type} is not one of ${Object.keys(ATTRS).join(', ')}`);
    const a = b.attributes;
    if (!a || typeof a !== 'object') return e.push(`${at}: attributes are missing`);
    for (const k of Object.keys(a)) if (!allowed.includes(k)) e.push(`${at}: attribute ${k} is not permitted on ${b.type}`);
    if (b.type === 'markdown') {
      if (!str(a.value)) e.push(`${at}: markdown needs attributes.value`);
      if (b.id !== undefined || b.validations !== undefined) e.push(`${at}: markdown takes no id or validations`);
      return;
    }
    if (b.id !== undefined) {
      if (!/^[A-Za-z0-9_-]+$/.test(String(b.id))) e.push(`${at}: id ${b.id} may hold only letters, digits, - and _`);
      if (ids.has(b.id)) e.push(`${at}: id ${b.id} is used twice`);
      ids.add(b.id);
    }
    if (!str(a.label)) e.push(`${at}: label must be a non-empty string`); else label(a.label, at);
    if (b.validations !== undefined) {
      for (const [k, v] of Object.entries(b.validations || {})) {
        if (!VALIDATIONS[b.type].includes(k)) e.push(`${at}: validation ${k} is not permitted on ${b.type}`);
        else if (k === 'required' && typeof v !== 'boolean') e.push(`${at}: validations.required must be true or false`);
        else if (k === 'min_length' && !(Number.isInteger(v) && v >= 0)) e.push(`${at}: min_length must be a whole number`);
      }
    }
    if (b.type === 'dropdown') {
      const o = a.options;
      if (!Array.isArray(o) || !o.length) return e.push(`${at}: dropdown options must be a non-empty list`);
      if (!o.every(str)) e.push(`${at}: every option must be a string (quote yes, no, true and numbers)`);
      if (new Set(o).size !== o.length) e.push(`${at}: options repeat`);
      if (o.some(x => String(x).trim().toLowerCase() === 'none')) e.push(`${at}: "None" is reserved`);
      if (a.multiple !== undefined && typeof a.multiple !== 'boolean') e.push(`${at}: multiple must be true or false`);
      if (a.default !== undefined) {
        if (!(Number.isInteger(a.default) && a.default >= 0 && a.default < o.length)) e.push(`${at}: default must index an option`);
        if (o.some(x => /^(none|n\/a)$/i.test(String(x).trim()))) e.push(`${at}: with a default, None and n/a can't be options`);
      }
    }
    if (b.type === 'checkboxes') {
      const o = a.options;
      if (!Array.isArray(o) || !o.length) return e.push(`${at}: checkbox options must be a non-empty list`);
      o.forEach((x, j) => {
        if (!x || typeof x !== 'object' || !str(x.label)) return e.push(`${at}.options[${j}]: needs a label`);
        for (const k of Object.keys(x)) if (!['label', 'required'].includes(k)) e.push(`${at}.options[${j}]: key ${k} is not permitted`);
        if (x.required !== undefined && typeof x.required !== 'boolean') e.push(`${at}.options[${j}]: required must be true or false`);
        label(x.label, `${at}.options[${j}]`);
      });
    }
  });
  if (!f.body.some(b => b && b.type && b.type !== 'markdown')) e.push('body needs at least one field that takes input');
  // an unquoted yes/no/on/off in the source would reach GitHub as a boolean, whatever this parser made of it
  source.split('\n').forEach((l, n) => {
    const m = l.replace(/\s+#.*$/, '').match(/^\s*(?:-\s+)?(?:([\w-]+):\s+)?(\S.*?)\s*$/);
    if (!m || !m[2] || /^["'|>[{]/.test(m[2])) return;
    const val = m[1] ? m[2] : (l.trim().startsWith('- ') ? m[2] : null);
    if (val && BOOLISH.test(val) && !['required', 'multiple', 'blank_issues_enabled'].includes(m[1])) e.push(`line ${n + 1}: quote "${val}", YAML reads it as a boolean`);
  });
  return e;
}

const repoFile = url => url.startsWith(REPO) ? decodeURIComponent(url.slice(REPO.length).replace(/^(blob|tree)\/main\//, '').split('#')[0]) : null;

test('each issue form follows GitHub\'s form schema', () => {
  assert.deepEqual(forms, ['pilot-blocker.yml', 'pilot-request.yml']);
  for (const f of forms) {
    const src = fs.readFileSync(path.join(DIR, f), 'utf8');
    assert.deepEqual(formErrors(parseYaml(src), src), [], f);
    // links in the markdown blocks are absolute (they show on GitHub, not in the checkout) and point at files here
    for (const [, url] of src.matchAll(/\]\((https:[^)\s]+)\)/g)) {
      const file = repoFile(url);
      if (file && !file.startsWith('security/')) assert.ok(fs.existsSync(path.join(ROOT, file)), `${f}: ${url}`);
    }
  }
});

test('the form checks catch the mistakes GitHub refuses', () => {
  const ok = { name: 'n', description: 'd', body: [{ type: 'input', id: 'a', attributes: { label: 'A' } }] };
  assert.deepEqual(formErrors(ok), []);
  const bad = (patch, want) => assert.ok(formErrors({ ...ok, ...patch }).some(x => want.test(x)), String(want));
  bad({ name: '' }, /name must be/);
  bad({ hello: 'world' }, /hello is not permitted/);
  bad({ body: [] }, /non-empty list/);
  bad({ body: [{ type: 'markdown', attributes: { value: 'hi' } }] }, /at least one field/);
  bad({ body: [{ type: 'x', attributes: { label: 'A' } }] }, /type x/);
  bad({ body: [{ type: 'input', id: 'a b', attributes: { label: 'A' } }] }, /letters, digits/);
  bad({ body: [{ type: 'input', id: 'a', attributes: { label: 'A' } }, { type: 'textarea', id: 'a', attributes: { label: 'B' } }] }, /used twice/);
  bad({ body: [{ type: 'input', attributes: { label: 'Your role' } }, { type: 'textarea', attributes: { label: 'your-role' } }] }, /repeats/);
  bad({ body: [{ type: 'dropdown', attributes: { label: 'A', options: ['x', 'None'] } }] }, /reserved/);
  bad({ body: [{ type: 'dropdown', attributes: { label: 'A', options: ['x', 'x'] } }] }, /repeat/);
  bad({ body: [{ type: 'dropdown', attributes: { label: 'A', options: [true] } }] }, /must be a string/);
  bad({ body: [{ type: 'dropdown', attributes: { label: 'A', options: ['x'], default: 3 } }] }, /default/);
  bad({ body: [{ type: 'dropdown', attributes: { label: 'A', options: ['x'] }, validations: { min_length: 2 } }] }, /min_length is not permitted/);
  bad({ body: [{ type: 'input', attributes: { label: 'A', options: ['x'] } }] }, /options is not permitted/);
  bad({ body: [{ type: 'checkboxes', attributes: { label: 'A', options: [{ label: 'x', id: 'y' }] } }] }, /id is not permitted/);
  bad({ body: [{ type: 'markdown', id: 'm', attributes: { value: 'v' } }, ok.body[0]] }, /no id/);
  assert.ok(formErrors(ok, 'name: n\noptions:\n  - yes\n').some(x => /quote "yes"/.test(x)));
});

test('the issue chooser keeps blank issues and links only to places that exist', () => {
  const c = parseYaml(fs.readFileSync(path.join(DIR, 'config.yml'), 'utf8'));
  assert.deepEqual(Object.keys(c).sort(), ['blank_issues_enabled', 'contact_links']);
  assert.equal(c.blank_issues_enabled, true, 'blank issues were allowed before the forms; keep them');
  assert.ok(c.contact_links.length >= 2);
  for (const l of c.contact_links) {
    assert.deepEqual(Object.keys(l).sort(), ['about', 'name', 'url']);
    assert.ok(str(l.name) && str(l.about) && /^https:\/\//.test(l.url), l.name);
    const file = repoFile(l.url);
    if (file && !file.startsWith('security/')) assert.ok(fs.existsSync(path.join(ROOT, file)), l.url);
  }
  assert.ok(c.contact_links.some(l => /\/security\/advisories\/new$/.test(l.url)), 'security reports go to private reporting, as SECURITY.md says');
});

const slug = h => h.trim().toLowerCase().replace(/[^\w\- ]+/g, '').replace(/ /g, '-');
const anchors = f => new Set(fs.readFileSync(f, 'utf8').split('\n').filter(l => /^#{1,6} /.test(l)).map(l => slug(l.replace(/^#+ /, ''))));
for (const doc of ['SUPPORT.md', 'docs/pilot/INTAKE.md']) {
  test(`links in ${doc} resolve`, () => {
    const file = path.join(ROOT, doc), text = fs.readFileSync(file, 'utf8');
    const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(m => m[1]).filter(u => !/^(https?:|mailto:)/.test(u));
    assert.ok(links.length > 3);
    for (const l of links) {
      const [p, a] = l.split('#'), target = p ? path.resolve(path.dirname(file), p) : file;
      assert.ok(fs.existsSync(target), `${doc}: ${l} does not exist`);
      if (a && target.endsWith('.md')) assert.ok(anchors(target).has(a), `${doc}: no heading #${a} in ${p || doc}`);
    }
  });
}

test('the pilot forms name the roadmap\'s offerings, every catalog vendor and every tool', () => {
  const field = (f, id) => form(f).body.find(b => b.id === id).attributes.options;
  // the offerings, from the header row of the roadmap's "Two offerings" table
  const row = read('docs/product/ROADMAP-2027H1.md').split('\n').find(l => /^\| \| \*\*A\. /.test(l));
  const offerings = [...row.matchAll(/\*\*[A-Z]\. ([^*]+)\*\*/g)].map(m => m[1]);
  assert.deepEqual(offerings, ['Neocloud Fleet Evidence', 'Hybrid Inference Review']);
  const intake = read('docs/pilot/INTAKE.md');
  for (const o of offerings) {
    assert.ok(field('pilot-request.yml', 'offering').some(x => x.startsWith(o + ':')), `form offers ${o}`);
    assert.ok(intake.includes(o), `intake names ${o}`);
  }
  // a vendor added to the shared catalog has to be added to the form too
  const vendors = new Set([...read('inference-sizer/src/accelerators.js').matchAll(/vendor: *'([^']+)'/g)].map(m => m[1]));
  assert.ok(vendors.size >= 6);
  for (const v of vendors) assert.ok(field('pilot-request.yml', 'accelerators').some(x => x.startsWith(v)), `form offers ${v}`);
  // every tool folder the package ships with a README of its own
  const pkg = JSON.parse(read('package.json'));
  const tools = pkg.files.map(f => f.replace(/\/$/, '')).filter(f => /^[\w-]+$/.test(f) && fs.existsSync(path.join(ROOT, f, 'README.md')) && !['mcp', 'schemas'].includes(f));
  assert.ok(tools.length >= 8, tools.join());
  for (const t of tools) assert.ok(field('pilot-blocker.yml', 'tool').some(x => x.split(' ')[0] === t), `blocker form lists ${t}`);
});

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
test('none of it ships in the npm package', { skip: spawnSync(npm, ['--version']).status !== 0 && 'npm not found', timeout: 120000 }, () => {
  const r = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const files = JSON.parse(r.stdout)[0].files.map(f => f.path);
  assert.ok(files.length > 100);
  for (const p of files) assert.ok(!/^(SUPPORT\.md|\.github\/|docs\/pilot\/)/.test(p), `${p} is packed`);
});
