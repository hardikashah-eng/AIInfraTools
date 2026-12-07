import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeExit, hhi, exitReadiness } from '../src/exit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'exit', ...args], { encoding: 'utf8', cwd: ROOT });
const ex = f => path.join(ROOT, 'examples', f);
const P = (r, p) => r.providers.find(x => x.provider === p);

test('normalizing: lead times, regions, API spend, alternatives inside and outside the allowed regions', () => {
  const { models } = normalizeExit({ models: { m: { demand_rps: 1, allowed_regions: ['eu-*'], deployments: [{ name: 'a', rps: 1, lead_time_days: 5, region: 'eu-1', max_replicas: 3 }, { name: 'b', provider: 'x', kind: 'api', rps: 1, cost_per_month: 730 }],
    alternatives: [{ name: 'in', provider: 'y', rps: 2, region: 'eu-2' }, { name: 'out', provider: 'z', rps: 2, region: 'us-1' }, { provider: 'w', rps: 2 }, { name: 'api', provider: 'v', kind: 'api', rps: 1, region: 'eu-3' }] } } });
  const m = models[0];
  assert.deepEqual(m.deployments.map(d => d.name), ['a', 'b', 'in', 'api']);
  assert.equal(m.deployments[0].leadTimeDays, 5);
  assert.equal(m.deployments[0].maxReplicas, 3);
  assert.equal(m.deployments[1].costPerMonth, 730);
  assert.equal(m.deployments[3].maxReplicas, 1, 'an API alternative is added once');
  assert.deepEqual(m.excluded.map(e => e.name), ['out', 'm-alt-2']);
  assert.match(m.excluded[1].why, /no region/);
  assert.throws(() => normalizeExit({ models: { m: { demand_rps: 1, deployments: [{ rps: 1 }], alternatives: [{ rps: 0 }] } } }), /rps must be positive/);
  assert.throws(() => normalizeExit({ providers: { x: { notice_days: 'soon' } }, models: { m: { demand_rps: 1, deployments: [{ rps: 1 }] } } }), /notice_days/);
  const open = normalizeExit({ models: { m: { demand_rps: 1, deployments: [{ rps: 1 }], alternatives: [{ provider: 'q', rps: 1 }] } } });
  assert.equal(open.models[0].deployments.length, 2, 'without allowed_regions every alternative counts');
});

test('HHI', () => {
  assert.equal(hhi([1]), 10000);
  assert.equal(hhi([0.5, 0.5]), 5000);
  assert.equal(hhi([]), 0);
});

test('the example: every verdict, the plan, the reasons, concentration', () => {
  const fleet = JSON.parse(spawnSync(process.execPath, ['-e', `import('${path.join(ROOT, 'src', 'cli.mjs').replace(/\\/g, '/')}').then(m => console.log(JSON.stringify(m.parseYaml(require('fs').readFileSync(process.argv[1], 'utf8')))))`, ex('exit-fleet.yaml')], { encoding: 'utf8' }).stdout);
  const r = exitReadiness(fleet);
  assert.deepEqual(r.providers.map(p => `${p.provider}:${p.verdict}`), ['openai:not-ready', 'aws:at-risk', 'api-provider:ready-with-adds', 'neocloud:ready']);
  assert.deepEqual(r.counts, { providers: 4, ready: 1, readyWithAdds: 1, atRisk: 1, notReady: 1 });
  assert.equal(P(r, 'openai').models[0].lockedIn, true);
  assert.deepEqual(P(r, 'aws').models[0].adds.map(a => [a.deployment, a.alternative, a.leadTimeDays]), [['vertex-eu', true, 30]]);
  assert.equal(P(r, 'aws').gapDays, 16);
  assert.match(P(r, 'aws').reasons[0], /30 days against a 14-day notice/);
  assert.deepEqual(P(r, 'api-provider').models[0].adds.map(a => [a.deployment, a.replicas]), [['dc1-row-a', 1]]);
  assert.ok(Math.abs(P(r, 'api-provider').addedPerMonth - 6.4 * 730) < 1e-6);
  assert.equal(P(r, 'neocloud').models[0].adds.length, 0);
  assert.equal(r.concentration.find(c => c.model === 'tools-agent').hhi, 10000);
  assert.equal(exitReadiness(fleet, { only: 'aws' }).providers.length, 1);
  assert.throws(() => exitReadiness(fleet, { only: 'nobody' }), /no deployment uses provider nobody/);
});

test('alternatives that still fall short, unknown lead times and notices, an unscalable path', () => {
  const base = alt => ({ models: { m: { demand_rps: 10, deployments: [{ name: 'p', provider: 'p', kind: 'api', rps: 10 }, { name: 'own', rps: 2, replicas: 1, scalable: false }], alternatives: alt } } });
  const short = exitReadiness(base([{ name: 'api2', provider: 'q', kind: 'api', rps: 3 }]));
  assert.equal(P(short, 'p').verdict, 'not-ready');
  assert.match(P(short, 'p').reasons[0], /stays 5 req\/s short/);
  const unknownLead = exitReadiness(Object.assign(base([{ name: 'nc', provider: 'q', rps: 4 }]), { providers: { p: { notice_days: 30 } } }));
  assert.equal(P(unknownLead, 'p').verdict, 'at-risk');
  assert.equal(P(unknownLead, 'p').maxLeadTimeDays, null);
  assert.match(P(unknownLead, 'p').reasons.join(' '), /lead time of nc is unknown/);
  const noNotice = exitReadiness(base([{ name: 'nc', provider: 'q', rps: 4, lead_time_days: 5 }]));
  assert.match(P(noNotice, 'p').reasons.join(' '), /no notice period is set for p/);
  const dflt = exitReadiness(base([{ name: 'nc', provider: 'q', rps: 4, lead_time_days: 5, cost_per_hour: 1 }]), { defaultNoticeDays: 10 });
  assert.equal(P(dflt, 'p').verdict, 'ready-with-adds');
  assert.equal(P(dflt, 'p').models[0].adds[0].replicas, 2);
  // the cheaper per req/s wins; ties go to the shorter lead time
  const pick = exitReadiness({ providers: { p: { notice_days: 99 } }, models: { m: { demand_rps: 4, deployments: [{ name: 'p', provider: 'p', kind: 'api', rps: 4 }],
    alternatives: [{ name: 'slow', provider: 'a', rps: 4, cost_per_hour: 4, lead_time_days: 60 }, { name: 'fast', provider: 'b', rps: 4, cost_per_hour: 4, lead_time_days: 5 }, { name: 'dear', provider: 'c', rps: 4, cost_per_hour: 9, lead_time_days: 1 }] } } });
  assert.equal(P(pick, 'p').models[0].adds[0].deployment, 'fast');
  // a provider with no capacity in use is not listed; self is never an exit
  const idle = exitReadiness({ models: { m: { demand_rps: 1, deployments: [{ name: 'own', rps: 2 }, { name: 'z', provider: 'z', replicas: 0, rps: 1 }] } } });
  assert.deepEqual(idle.providers, []);
});

test('CLI: the report, --provider, --notice-days, --fail, JSON', () => {
  const t = cli(['--fleet', ex('exit-fleet.yaml')]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /1 not ready, 1 at risk, 1 ready with additions, 1 ready/);
  assert.match(t.stdout, /alternative us-neocloud not considered/);
  assert.match(t.stdout, /add new vertex-eu \(30 d\)/);
  assert.equal(cli(['--fleet', ex('exit-fleet.yaml'), '--fail']).status, 3);
  assert.equal(cli(['--fleet', ex('exit-fleet.yaml'), '--provider', 'neocloud', '--fail']).status, 0);
  const j = JSON.parse(cli(['--fleet', ex('exit-fleet.yaml'), '--provider', 'aws', '--json']).stdout);
  assert.equal(j.kind, 'aiinfra.inference.exit');
  assert.equal(j.providers[0].verdict, 'at-risk');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-'));
  const f = path.join(dir, 'f.json');
  fs.writeFileSync(f, JSON.stringify({ models: { m: { demand_rps: 4, deployments: [{ name: 'p', provider: 'p', kind: 'api', rps: 4 }], alternatives: [{ name: 'nc', provider: 'q', rps: 2 }] } } }));
  const u = cli(['--fleet', f]);
  assert.match(u.stdout, /lead time \?/);
  assert.match(u.stdout, /notice\s+slowest add/);
  assert.equal(cli(['--fleet', f, '--notice-days', 'x']).status, 2);
  assert.equal(cli([]).status, 2);
});
