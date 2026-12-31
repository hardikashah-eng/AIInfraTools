// gpu-health metrics-lint, rule label-value: matchers on a label value an upstream release rewrites, though the label
// keeps its name. From NVIDIA Dynamo's breaking-change ledger: v1.7.0 renames the KV DC Relay to Pool Relay
// (service="kv_dc_relay" → service="pool_relay", #17215), and the Upcoming v1.9.0 writes the worker_id,
// router_worker_id and router_id instance IDs as lowercase hex (#19460). Fixtures are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extract } from '../src/promql.mjs';
import { metricsLint, metricsLintText, parseScrape } from '../src/metrics-lint.mjs';
import { LABEL_VALUE_CHANGES, VALUE_CHANGE_BY_LABEL } from '../src/metric-renames.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'gpu-health.mjs'), 'metrics-lint', ...args], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'label-values-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const ruleFile = (exprs, kind = 'alert') => JSON.stringify({ groups: [{ name: 'g', rules: exprs.map((expr, i) => ({ [kind]: kind === 'alert' ? `A${i}` : `r:${i}`, expr })) }] });
const lint = (exprs, scrape = null, kind = 'alert') => metricsLint({ files: [{ file: 'r.json', text: ruleFile(exprs, kind) }], scrapes: scrape === null ? [] : [{ file: 's.prom', text: scrape }] })
  .findings.filter(f => f.rule === 'label-value');
const HEX = '# TYPE dynamo_component_requests_total counter\ndynamo_component_requests_total{worker_id="7b",router_id="1c8"} 3\nup{service="pool_relay"} 1\n';
const DEC = 'dynamo_component_requests_total{worker_id="123"} 3\nup{service="kv_dc_relay"} 1\n';
const Q = 'sum(rate(dynamo_component_requests_total{worker_id="123"}[5m])) > 0';

test('extract keeps each matcher\'s operator and value', () => {
  const l = extract('a{worker_id="123", router_id=~"[0-9]+", service!="x", b!~"y"} + c{d=e}').labels;
  assert.deepEqual(l.filter(x => x.context === 'matcher').map(x => [x.name, x.op, x.value]), [['worker_id', '=', '123'], ['router_id', '=~', '[0-9]+'], ['service', '!=', 'x'], ['b', '!~', 'y'], ['d', '=', null]]);
  assert.deepEqual(extract('sum by (worker_id) (a)').labels, [{ name: 'worker_id', context: 'grouping' }]);
});

test('the value map: which matchers select only the old form, and their new form', () => {
  const hex = VALUE_CHANGE_BY_LABEL.worker_id;
  assert.equal(VALUE_CHANGE_BY_LABEL.router_worker_id, hex);
  assert.equal(VALUE_CHANGE_BY_LABEL.router_id, hex);
  const yes = [['=', '123'], ['!=', '10'], ['=~', '[0-9]+'], ['=~', '\\d+'], ['=~', '^[0-9]+$'], ['=~', '[0-9]{2,}'], ['=~', '12|3'], ['!~', '[0-9]*']];
  const no = [['=', '7'], ['=', '7b'], ['=~', '.*'], ['=~', '1|2'], ['=~', '[0-9a-f]+'], ['=', ''], ['=~', '7b|123x']];
  for (const [op, v] of yes) assert.ok(hex.matches(op, v), `${op}"${v}"`);
  for (const [op, v] of no) assert.ok(!hex.matches(op, v), `${op}"${v}" is not decimal-only`);
  assert.equal(hex.rewrite('123'), '7b');
  assert.equal(hex.rewrite('12|3'), 'c|3');
  assert.equal(hex.rewrite('^[0-9]+$'), '^[0-9a-f]+$');
  assert.equal(hex.rewrite('\\d+'), '[0-9a-f]+');
  assert.equal(hex.rewrite('7b'), null);
  const relay = VALUE_CHANGE_BY_LABEL.service;
  assert.ok(relay.matches('=', 'kv_dc_relay') && relay.matches('=~', 'kv_dc_relay|frontend') && relay.matches('!~', '(kv_dc_relay)'));
  assert.ok(!relay.matches('=~', 'kv_dc_relay|pool_relay'), 'a regex that already names the new value');
  assert.ok(!relay.matches('=', 'my_kv_dc_relay') && !relay.matches('=~', 'kv_dc_relay_v2'));
  assert.equal(relay.rewrite('kv_dc_relay|frontend'), 'pool_relay|frontend');
  for (const c of LABEL_VALUE_CHANGES) assert.match(c.source, /docs\.nvidia\.com\/dynamo\/reference\/releases\/deprecations .*github\.com\/ai-dynamo\/dynamo\/pull\/\d+/);
});

test('parseScrape keeps the values of the watched labels only', () => {
  const s = parseScrape('a{worker_id="7b",gpu="0",x="a\\"b"} 1\na{worker_id="1c"} 1\n', 's.prom');
  assert.deepEqual([...s.values.get('worker_id')], ['7b', '1c']);
  assert.ok(!s.values.has('gpu'));
  assert.ok(s.labels.has('x'), 'an escaped quote in a value does not end the label list');
});

test('without a scrape: a warning for a shipped change, info for an upcoming one', () => {
  const [relay] = lint(['up{service="kv_dc_relay"} == 0']);
  assert.equal(relay.severity, 'warning');
  assert.match(relay.message, /NVIDIA Dynamo v1\.7\.0 renames the KV DC Relay to Pool Relay/);
  assert.match(relay.message, /give --scrape/);
  assert.equal(relay.suggestion, 'match the new form: service="pool_relay" (while both run, service=~"kv_dc_relay|pool_relay" covers both)');
  const [hex] = lint([Q]);
  assert.equal(hex.severity, 'info');
  assert.match(hex.message, /v1\.9\.0 \(upcoming in the ledger\)/);
  assert.match(hex.message, /worker_id="123" selects nothing and this alert can never fire/);
  assert.equal(hex.suggestion, 'match the new form: worker_id="7b" (while both run, worker_id=~"123|7b" covers both)');
  assert.equal(hex.label, 'worker_id');
  assert.equal(hex.metric, null);
});

test('with a scrape in the new form: an error; still in the old form: info', () => {
  const [e] = lint([Q], HEX);
  assert.equal(e.severity, 'error');
  assert.match(e.message, /carries worker_id values like "7b" and none in the old form/);
  assert.equal(e.suggestion, 'match the new form: worker_id="7b"', 'no both-forms hint once the old form is gone');
  const [i] = lint([Q], DEC);
  assert.equal(i.severity, 'info');
  assert.match(i.message, /still carries the old form \("123"\), so this works today/);
  const [n] = lint([Q], 'other_metric{x="1"} 1\n');
  assert.equal(n.severity, 'info');
  assert.match(n.message, /the scrapes given carry neither form/);
  const [r] = lint(['up{service="kv_dc_relay"} == 0'], HEX);
  assert.equal(r.severity, 'error');
});

test('regex and negative matchers say what actually happens', () => {
  const [part] = lint(['sum by (worker_id) (dynamo_x{worker_id=~"[0-9]+"})'], HEX, 'record');
  assert.match(part.message, /matches only the IDs whose hex form has no letter, so this drops part of the fleet without a sign/);
  assert.equal(part.suggestion, 'match the new form: worker_id=~"[0-9a-f]+"');
  const [alert] = lint(['dynamo_x{router_id=~"\\\\d+"} > 0'], HEX);
  assert.match(alert.message, /this alert silently watches part of the fleet/);
  const [neg] = lint(['dynamo_x{worker_id!="42"} > 0']);
  assert.match(neg.message, /worker_id!="42" stops excluding anything/);
  assert.equal(neg.suggestion, 'match the new form: worker_id!="2a" (while both run, worker_id!~"42|2a" covers both)');
  const [alt] = lint(['dynamo_x{worker_id=~"12|34"} > 0']);
  assert.match(alt.message, /selects nothing/, 'a list of decimal IDs is not a partial match');
});

test('nothing to report: values that read the same, groupings, other labels, the new form', () => {
  assert.deepEqual(lint(['dynamo_x{worker_id="7"} > 0', 'sum by (worker_id) (dynamo_x)', 'dynamo_x{instance="123"} > 0', 'dynamo_x{worker_id="7b"} > 0', 'up{service="pool_relay"} == 0', 'dynamo_x{worker_id=~"$worker"} > 0']), []);
});

test('Grafana: a panel and a variable query with an old matcher', () => {
  const dash = { panels: [{ title: 'Relay', targets: [{ expr: 'rate(dynamo_relay_bytes_total{service="kv_dc_relay"}[5m])' }] }],
    templating: { list: [{ name: 'w', type: 'query', query: 'label_values(dynamo_x{router_worker_id="4096"}, router_worker_id)' }] } };
  const r = metricsLint({ files: [{ file: 'd.json', text: JSON.stringify(dash) }], scrapes: [{ file: 's.prom', text: HEX }] }).findings.filter(f => f.rule === 'label-value');
  assert.deepEqual(r.map(f => [f.where, f.severity]), [['panel "Relay"', 'error'], ['variable $w', 'info']]);
  assert.match(r[1].message, /this variable has no values/);
  assert.equal(r[1].suggestion.startsWith('match the new form: router_worker_id="1000"'), true);
});

test('CLI: text output and --fail', () => {
  const rules = write('rules.json', ruleFile([Q]));
  const scrape = write('dyn.prom', HEX);
  const t = cli([rules, '--scrape', scrape]);
  assert.match(t.stdout, /ERROR {3}label-value {5}alert A0 \(group g\) · label worker_id/);
  assert.match(t.stdout, /source: https:\/\/docs\.nvidia\.com\/dynamo\/reference\/releases\/deprecations https:\/\/github\.com\/ai-dynamo\/dynamo\/pull\/19460/);
  assert.equal(cli([rules, '--scrape', scrape, '--fail']).status, 3);
  const text = metricsLintText(metricsLint({ files: [{ file: 'r.json', text: ruleFile([Q]) }] }));
  assert.match(text, /INFO {4}label-value/);
});
