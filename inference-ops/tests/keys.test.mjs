import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { label, listOf, effectiveModels, auditKeys } from '../src/keys.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'keys', ...args], { encoding: 'utf8', cwd: ROOT });
const ex = f => path.join(ROOT, 'examples', f);
const NOW = Date.parse('2026-12-06T00:00:00Z');
const rulesOf = (r, key) => r.findings.filter(f => !key || f.key === key).map(f => f.rule).sort();

test('labels, export shapes and effective models', () => {
  assert.equal(label({ key_alias: 'a', key_name: 'sk-…x' }), 'a');
  assert.equal(label({ key_name: 'sk-…x' }), 'sk-…x');
  assert.equal(label({ token: '0123456789abcdef' }), '…abcdef');
  assert.equal(label({}), '(unnamed key)');
  assert.deepEqual(listOf(null, 'keys'), []);
  assert.deepEqual(listOf([1], 'keys'), [1]);
  assert.deepEqual(listOf({ keys: [1] }, 'keys'), [1]);
  assert.deepEqual(listOf({ data: [2] }, 'teams'), [2]);
  assert.deepEqual(listOf({ key: 'h', info: { key_alias: 'x' } }, 'keys'), [{ token: 'h', key_alias: 'x' }]);
  assert.throws(() => listOf({ nope: 1 }, 'keys'), /expected a list of keys/);
  assert.deepEqual(effectiveModels({ models: ['a'] }), ['a']);
  assert.equal(effectiveModels({ models: ['all-proxy-models'] }), null);
  assert.deepEqual(effectiveModels({ models: [] }, { models: ['t'] }), ['t']);
  assert.equal(effectiveModels({}, { models: ['*'] }), null);
  // all-team-models: the key defers to its team's list (every model with no team, or a team with no list)
  assert.deepEqual(effectiveModels({ models: ['all-team-models'] }, { models: ['t'] }), ['t']);
  assert.equal(effectiveModels({ models: ['all-team-models'] }), null);
  assert.equal(effectiveModels({}, { models: [] }), null);
  assert.equal(effectiveModels({}), null);
});

test('ownership, budgets, expiry, lifetime, stale and unused keys', () => {
  const policy = { keys: { require_owner: true, require_budget: true, require_expiry: true, max_lifetime_days: 365, stale_after_days: 90 } };
  const keys = [
    { key_alias: 'ok', team_id: 't', models: ['m'], max_budget: 10, expires: '2027-06-01', created_at: '2026-11-01', last_active: '2026-12-01' },
    { key_alias: 'orphan', models: ['m'], max_budget: 1, expires: '2027-01-01', created_at: '2026-11-01', last_active: '2026-12-01' },
    { key_alias: 'teamcap', team_id: 't', models: ['m'], expires: '2027-01-01', created_at: '2026-11-01', last_active: '2026-12-01' },
    { key_alias: 'nocap', user_id: 'u', models: ['m'], expires: '2027-01-01', created_at: '2026-11-01', last_active: '2026-12-01' },
    { key_alias: 'forever', user_id: 'u', models: ['m'], max_budget: 1, created_at: '2026-11-01', last_active: '2026-12-01' },
    { key_alias: 'long', user_id: 'u', models: ['m'], max_budget: 1, created_at: '2026-01-01', expires: '2028-01-01', last_active: '2026-12-01' },
    { key_alias: 'stale', user_id: 'u', models: ['m'], max_budget: 1, expires: '2027-01-01', created_at: '2026-11-01', last_active: '2026-06-01' },
    { key_alias: 'unused', user_id: 'u', models: ['m'], max_budget: 1, expires: '2027-01-01', created_at: '2026-01-01' },
    { key_alias: 'spent', user_id: 'u', models: ['m'], max_budget: 1, expires: '2027-01-01', created_at: '2026-01-01', spend: 3 },
    { key_alias: 'blocked', blocked: true },
    { key_alias: 'expired', expires: '2026-01-01' },
    { key_alias: 'team-blocked', team_id: 'gone' },
  ];
  const teams = [{ team_id: 't', models: ['m'], max_budget: 100 }, { team_id: 'gone', blocked: true }];
  const r = auditKeys(keys, teams, policy, { now: NOW });
  assert.deepEqual(rulesOf(r, 'ok'), []);
  assert.deepEqual(rulesOf(r, 'orphan'), ['keys/no-owner']);
  assert.deepEqual(rulesOf(r, 'teamcap'), ['keys/team-budget-only']);
  assert.deepEqual(rulesOf(r, 'nocap'), ['keys/no-budget']);
  assert.deepEqual(rulesOf(r, 'forever'), ['keys/no-expiry']);
  assert.deepEqual(rulesOf(r, 'long'), ['keys/long-lived']);
  assert.deepEqual(rulesOf(r, 'stale'), ['keys/stale']);
  assert.deepEqual(rulesOf(r, 'unused'), ['keys/unused']);
  assert.deepEqual(rulesOf(r, 'spent'), []);
  for (const k of ['blocked', 'expired', 'team-blocked']) assert.deepEqual(rulesOf(r, k), [], `${k} is not checked`);
  assert.equal(r.keys, 12);
  assert.equal(r.active, 9);
  assert.equal(r.rows.find(x => x.key === 'expired').expired, true);
  // with no keys section, only the every-model warning remains
  const bare = auditKeys([{ key_alias: 'x' }], [], {}, { now: NOW });
  assert.deepEqual(rulesOf(bare), ['keys/all-models']);
  assert.deepEqual(auditKeys([{ key_alias: 'x', team_id: 'ghost' }], [], {}, { now: NOW }).findings[0].message.match(/not in the team export/) && true, true);
  // unparseable dates are treated as absent
  assert.deepEqual(rulesOf(auditKeys([{ key_alias: 'x', models: ['m'], user_id: 'u', expires: 'soon' }], [], { keys: { require_expiry: true } }, { now: NOW })), ['keys/no-expiry']);
});

test('data-class access: direct, through the team, through aliases, and every-model keys against the config', () => {
  const policy = { classes: { eu: { groups: ['support-*'], teams: ['support'] }, open: { groups: ['chat'] } } };
  const cfg = { model_list: [{ model_name: 'support-agent' }, { model_name: 'chat' }, { model_name: 'openai/*' }], router_settings: { model_group_alias: { helpdesk: 'support-agent', desk2: { model: 'support-agent' } } } };
  const keys = [
    { key_alias: 'cleared', team_id: 'support', models: ['support-agent'] },
    { key_alias: 'growth', team_id: 'growth', models: ['support-agent', 'chat'] },
    { key_alias: 'via-team', team_id: 'growth' },
    { key_alias: 'via-alias', team_id: 'growth', models: ['helpdesk'] },
    { key_alias: 'via-alias-obj', models: ['desk2'] },
    { key_alias: 'everything', team_id: 'growth', models: ['all-proxy-models'] },
    { key_alias: 'chat-only', team_id: 'growth', models: ['chat'] },
    { key_alias: 'team-models', team_id: 'growth', models: ['all-team-models'] },
  ];
  const r = auditKeys(keys, [{ team_id: 'growth', models: ['support-agent'] }], policy, { cfg, now: NOW });
  const err = r.findings.filter(f => f.rule === 'keys/class-access');
  assert.deepEqual(err.map(f => f.key).sort(), ['everything', 'growth', 'team-models', 'via-alias', 'via-alias-obj', 'via-team']);
  assert.match(err.find(f => f.key === 'growth').fix, /Remove support-agent from its models/);
  assert.match(err.find(f => f.key === 'everything').fix, /Restrict the key/);
  assert.match(err.find(f => f.key === 'via-alias-obj').message, /\(no team\)/);
  assert.deepEqual(r.rows.find(x => x.key === 'chat-only').classes, [], 'a class with no teams list is not checked');
  // without a config, an every-model key is checked against the class's patterns
  const r2 = auditKeys([{ key_alias: 'all', team_id: 'x' }], [], policy, { now: NOW });
  assert.match(r2.findings.find(f => f.rule === 'keys/class-access').message, /support-\*/);
});

test('CLI: the example, --fail and --strict, a fixed --now, a bad --now', () => {
  const base = ['--keys', ex('keys.json'), '--teams', ex('keys-teams.json'), '--policy', ex('policy.yaml'), '--now', '2026-12-06T00:00:00Z'];
  const r = cli([...base, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.kind, 'aiinfra.inference.keys');
  assert.deepEqual(j.findings.filter(f => f.level === 'error').map(f => f.key).sort(), ['ci-smoke', 'growth-experiments']);
  assert.equal(cli([...base, '--fail']).status, 3);
  assert.match(cli(base).stdout, /To fix:/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-'));
  fs.writeFileSync(path.join(dir, 'k.json'), JSON.stringify({ keys: [{ key_alias: 'a', user_id: 'u', models: ['chat-global', 'x', 'y', 'z'], expires: '2027-01-01', created_at: '2026-11-01', last_active: '2026-12-01' }] }));
  const w = ['--keys', path.join(dir, 'k.json'), '--policy', ex('policy.yaml'), '--now', '2026-12-06T00:00:00Z'];
  assert.equal(cli([...w, '--fail']).status, 0);
  assert.equal(cli([...w, '--fail', '--strict']).status, 3);
  assert.match(cli(w).stdout, /\+1/);
  assert.notEqual(cli([...w, '--now', 'yesterday']).status, 0);
});
