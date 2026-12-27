// aiinfra inference retire --usage: a request count or spend it can't read is exit 2 naming the file, row, group and
// column, not a plan that ranks the group as one nobody calls or a spend total that leaves the row out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readUsage } from '../src/retire.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-usage-'));
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const BASE = ['retire', '--config', 'examples/retire-litellm.yaml', '--catalog', 'examples/retire-costmap.json', '--retire', 'examples/retire-notices.csv', '--date', '2026-12-10', '--days', '45', '--json'];
const cli = usage => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...BASE, '--usage', usage], { encoding: 'utf8', cwd: ROOT });
const refused = (r, re) => {
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.stdout, '', 'no plan on stdout');
  assert.match(r.stderr, re);
};

test('a spend with a currency sign or thousands separators is refused, not dropped from the total', () => {
  // main: coding-agent's spend came out as 12 (the readable row alone), exit 0
  const f = file('dollar.csv', 'model_group,requests,spend\ncoding-agent,120000,"$8,400.50"\ncoding-agent,100,12\n');
  refused(cli(f), /dollar\.csv row 1 \(coding-agent\): spend must be a number, 0 or more, with no currency sign or thousands separators \(got "\$8,400\.50"\)/);
  for (const bad of ['$12', '1,200', '12 USD', '-3', 'n/a']) {
    refused(cli(file('spend.csv', `model_group,requests,spend\nsummarizer,9000,"${bad}"\n`)), /row 1 \(summarizer\): spend must be a number/);
  }
});

test('a row with no request count is refused, not counted as a group nobody calls', () => {
  // main: a LiteLLM spend-log export (one row per call, no requests column) ranked every group 0 requests, priority low
  const f = file('spendlog.csv', 'model_group,spend,total_tokens\ncoding-agent,0.0021,900\ncoding-agent,0.0019,850\nnano-batch,0.0001,120\n');
  refused(cli(f), /spendlog\.csv row 1 \(coding-agent\): needs requests \(or count, request_count\); write 0 for a group nobody called/);
  refused(cli(file('blank.csv', 'model_group,requests,count\nsummarizer,,\n')), /row 1 \(summarizer\): needs requests/);
});

test('a request count below 0 or with separators is refused, naming the column it came from', () => {
  // main: -120000 requests marked coding-agent low priority, exit 0
  refused(cli(file('neg.csv', 'model_group,requests\ncoding-agent,-120000\n')), /neg\.csv row 1 \(coding-agent\): requests must be a number, 0 or more, with no thousands separators \(got -120000\)/);
  refused(cli(file('sep.csv', 'model_group,count\nnano-batch,"3,400"\n')), /row 1 \(nano-batch\): count must be a number, 0 or more, with no thousands separators \(got "3,400"\)/);
  refused(cli(file('rows.json', JSON.stringify([{ model_group: 'nano-batch', requests: 3400 }, { model_group: 'summarizer', request_count: true }]))), /row 2 \(summarizer\): request_count must be a number/);
});

test('readable figures plan as before: plain decimals, JSON numbers, a blank spend is unknown, 0 is nobody calling', () => {
  const f = file('ok.csv', 'model_group,requests,spend\ncoding-agent,1.2e5,8400.50\ncoding-agent, 100 ,+12\nlong-context,800,\nbuild-agent,0,0\n');
  const r = cli(f);
  assert.equal(r.status, 0, r.stderr);
  const g = Object.fromEntries(JSON.parse(r.stdout).groups.map(x => [x.group, x]));
  assert.deepEqual([g['coding-agent'].requests, g['coding-agent'].spend, g['coding-agent'].priority], [120100, 8412.5, 'high']);
  assert.deepEqual([g['long-context'].requests, g['long-context'].spend, g['long-context'].priority], [800, null, 'high']);
  assert.deepEqual([g['build-agent'].requests, g['build-agent'].spend, g['build-agent'].priority], [0, 0, 'low']);
  assert.deepEqual(readUsage([{ model: 'a', count: '7', spend: 0.5, site: 'eu' }]), [{ group: 'a', site: 'eu', requests: 7, spend: 0.5 }]);
  const ex = cli('examples/retire-usage.csv');
  assert.equal(ex.status, 0, ex.stderr);
});
