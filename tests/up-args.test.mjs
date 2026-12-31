// aiinfra up reads its own flags in both spellings, --flag VALUE and --flag=VALUE, and refuses what neither it nor
// deploy/cloud/up.sh takes before it looks at the machine or runs anything. Before, --plan and --from-plan were found
// with args.includes/indexOf: `aiinfra up k8s --plan=FILE` handed `--plan=FILE` to up.sh instead of writing the plan,
// and `aiinfra up --from-plan=FILE` detected a target and handed `--from-plan=FILE` to up.sh without checking the plan.
// No installer runs here: up.sh is an injected runner that records its arguments, and the probe is a stand-in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as Up from '../bin/up.mjs';
import { cloneImageTag } from '../bin/plan.mjs';

// run from a clone, a cluster plan also names the clone's images (tests/plan.test.mjs)
const CT = cloneImageTag(), K8S_AI = ['k8s', '--namespace', 'ai', ...(CT ? ['--image-tag', CT] : [])];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiinfra-up-args-'));
const probe = o => ({ has: c => (o.has || []).includes(c), context: () => o.context ?? null, reaches: () => !!o.reaches, docker: () => o.docker ?? null });
const k8s = probe({ has: ['kubectl'], context: 'prod-east', reaches: true });
// a probe that fails the test if anything looks at the machine
const untouched = { has: () => assert.fail('probed the machine'), context: () => assert.fail('probed kubectl'), reaches: () => assert.fail('probed kubectl'), docker: () => assert.fail('probed docker') };
// run fn with stdout and stderr captured (Plan.main and fromPlan write to both)
function quiet(fn) {
  const out = [], o = process.stdout.write, e = process.stderr.write;
  process.stdout.write = s => { out.push(String(s)); return true; }; process.stderr.write = s => { out.push(String(s)); return true; };
  try { return { r: fn(), text: out.join('') }; } finally { process.stdout.write = o; process.stderr.write = e; }
}
const recorder = () => { const calls = []; return { calls, run: a => { calls.push(a); return { status: 0 }; } }; };

test('--plan=FILE writes the plan and runs nothing, like --plan FILE', () => {
  const file = path.join(tmp, 'eq-plan.json'), { calls, run } = recorder();
  const w = quiet(() => Up.main(['k8s', '--namespace=ai', `--plan=${file}`], k8s, run));
  assert.equal(w.r, 0, w.text);
  assert.equal(calls.length, 0, '--plan=FILE must not run up.sh');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).command, ['deploy/cloud/up.sh', ...K8S_AI]);
  assert.match(w.text, new RegExp(`aiinfra up --from-plan ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  // the target may follow --plan, as before: `--plan vm` plans for vm into the default file name
  const cwd = process.cwd(); process.chdir(tmp);
  try {
    const v = quiet(() => Up.main(['--plan', 'vm'], untouched, run));
    assert.equal(v.r, 0, v.text); assert.equal(calls.length, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'aiinfra-plan.json'), 'utf8')).target, 'vm');
  } finally { process.chdir(cwd); }
});

test('--from-plan=FILE checks the plan and runs exactly its command, like --from-plan FILE', () => {
  const file = path.join(tmp, 'from-plan.json'), { calls, run } = recorder();
  assert.equal(quiet(() => Up.main(['k8s', '--namespace', 'ai', '--plan', file], k8s, run)).r, 0);
  const r = quiet(() => Up.main([`--from-plan=${file}`], k8s, run));
  assert.equal(r.r, 0, r.text);
  assert.match(r.text, /running the plan in /);
  assert.equal(calls.length, 1);
  assert.match(calls[0][0], /deploy\/cloud\/up\.sh$/);
  assert.deepEqual(calls[0].slice(1), K8S_AI, 'the plan\'s command, not --from-plan=FILE');
  // and it is refused, running nothing, when kubectl's context moved since the review
  const moved = quiet(() => Up.main([`--from-plan=${file}`], probe({ has: ['kubectl'], context: 'other', reaches: true }), run));
  assert.equal(moved.r, 3, moved.text); assert.equal(calls.length, 1); assert.match(moved.text, /not running the plan/);
  // every option is in the plan: more on the command line is refused in either spelling
  for (const argv of [[`--from-plan=${file}`, '--namespace=x'], ['k8s', `--from-plan=${file}`], [`--from-plan=${file}`, '--detect']]) {
    const x = quiet(() => Up.main(argv, untouched, run));
    assert.equal(x.r, 2, argv.join(' ')); assert.match(x.text, /takes the plan file and nothing else/);
  }
  assert.equal(calls.length, 1);
});

test('up.sh options given as --option=VALUE reach up.sh as two words, the form it reads', () => {
  const { calls, run } = recorder();
  assert.equal(quiet(() => Up.main(['k8s', '--site=edge-1', '--expose=internal', '--values=a.yaml', '--values', 'b.yaml', '--dry-run'], untouched, run)).r, 0);
  assert.deepEqual(calls[0].slice(1), ['k8s', '--site', 'edge-1', '--expose', 'internal', '--values', 'a.yaml', '--values', 'b.yaml', '--dry-run']);
  // a target after the options is still the target (it went to up.sh as an unknown option before)
  assert.equal(quiet(() => Up.main(['--dry-run', 'vm'], untouched, run)).r, 0);
  assert.deepEqual(calls[1].slice(1), ['vm', '--dry-run']);
});

test('unknown flags, missing values, bare words and repeats are refused before anything is probed or run', () => {
  const { calls, run } = recorder();
  const cases = [
    [['k8s', '--namespce', 'ai'], /unknown option --namespce/],
    [['k8s', '--dry-run=yes'], /--dry-run takes no value/],
    [['k8s', '--site'], /--site needs a value/],
    [['k8s', '--site', '--dry-run'], /--site needs a value/],
    [['k8s', '--site='], /--site needs a value/],
    [['k8s', 'prod'], /unexpected argument prod/],
    [['k8s', 'vm'], /two targets, k8s and vm/],
    [['k8s', '--expose', 'private', '--expose=public'], /--expose is given twice/],
    [['--plan='], /--plan= needs a file name/],
    [['--from-plan'], /--from-plan needs the plan file/],
    [['--from-plan='], /--from-plan needs the plan file/],
    [['--detect=k8s'], /--detect takes no value/],
  ];
  for (const [argv, why] of cases) {
    const x = quiet(() => Up.main(argv, untouched, run));
    assert.equal(x.r, 2, `${argv.join(' ')}: ${x.text}`);
    assert.match(x.text, /^aiinfra up: /, argv.join(' '));
    assert.match(x.text, why, argv.join(' '));
    assert.match(x.text, /aiinfra up \[TARGET\] \[options\]/, `${argv.join(' ')} prints the usage`);
  }
  assert.equal(calls.length, 0, 'nothing ran');
  const both = quiet(() => Up.main(['k8s', '--detect', '--plan'], untouched, run));
  assert.equal(both.r, 2); assert.match(both.text, /--detect and --plan/);
  assert.equal(calls.length, 0);
});
