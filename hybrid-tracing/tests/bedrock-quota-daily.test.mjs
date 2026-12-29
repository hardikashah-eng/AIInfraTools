// aiinfra hybrid bedrock-quota: Bedrock's Cross-Model Max Tokens Per Day quota (per account and Region, every model,
// since 21 September 2026) and stated output burndown rates. Synthetic rows, in the shape fromRows reads; the counting
// rule (input + cache write + output × burndown, cache reads free) follows AWS's token burndown page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze, dailyUse, burndownOf, perModel, fromRows, BURNDOWN, DAY } from '../src/bedrock-quota.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'hybrid.mjs'), 'bedrock-quota', ...args], { encoding: 'utf8' });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bedrock-daily-'));
const D0 = Date.parse('2026-12-22T00:00:00Z') / 1000;
const A = 'us.anthropic.claude-sonnet-4-6-v1', B = 'eu.anthropic.claude-mythos-5-2', G = 'openai.gpt-5-6-sol';
// EstimatedTPMQuotaUsage for one model, one value per hour starting at `from`, for `hours` hours
const est = (model, from, hours, perHour) => Array.from({ length: hours }, (_, h) => ({ t: from + h * 3600, model, metric: 'EstimatedTPMQuotaUsage', value: perHour }));
const ids = r => r.findings.map(f => f.id);

test('stated burndown rates: GPT-5.6 Sol, Terra and Luna 10x, Claude Mythos 5.x 2.5x; --burndown first; else 1:1', () => {
  assert.deepEqual(burndownOf(G), { rate: 10, from: BURNDOWN[0].what });
  for (const m of ['openai.gpt-5-6-terra', 'us.openai.gpt-5.6-luna-v1:0']) assert.equal(burndownOf(m).rate, 10, m);
  for (const m of ['anthropic.claude-mythos-5', 'eu.anthropic.claude-mythos-5-2', 'global.anthropic.claude-mythos-5-1-v1:0']) assert.equal(burndownOf(m).rate, 2.5, m);
  for (const m of ['anthropic.claude-mythos-5-5', 'openai.gpt-5-6-solar', 'openai.gpt-5-7-sol', A]) assert.equal(burndownOf(m).rate, 1, m);
  assert.deepEqual(burndownOf(A, perModel([`${A}=5`], '--burndown')), { rate: 5, from: '--burndown' });
  assert.equal(burndownOf(B, perModel(['3'], '--burndown')).rate, 2.5, 'a stated rate wins over a bare --burndown');
  assert.equal(burndownOf(B, perModel([`${B}=4`], '--burndown')).rate, 4, 'a per-model --burndown wins over the table');
  assert.throws(() => perModel(['0'], '--burndown'), /positive number/);
});

test('without EstimatedTPMQuotaUsage the stated rate counts output; with it the estimate is used as is', () => {
  const rows = [
    { t: D0, model: B, metric: 'InputTokenCount', value: 1000 }, { t: D0, model: B, metric: 'OutputTokenCount', value: 100 },
    { t: D0, model: B, metric: 'CacheReadInputTokenCount', value: 5000 }, { t: D0, model: B, metric: 'CacheWriteInputTokenCount', value: 200 },
  ];
  const r = analyze(fromRows(rows).points);
  const m = r.models[0];
  assert.equal(m.quotaUse.peakPerMinute, 1000 + 200 + 100 * 2.5, 'cache reads are free; output at 2.5x');
  assert.match(m.quotaUse.source, /output counted 2\.5x, Claude Mythos/);
  assert.match(r.findings.find(f => f.id === 'no-estimate').message, /output at 2\.5x/);
  const one = analyze(fromRows(rows.map(x => ({ ...x, model: A }))).points);
  assert.equal(one.models[0].quotaUse.peakPerMinute, 1300);
  assert.match(one.findings.find(f => f.id === 'no-estimate').advice, /--burndown/);
  const withEst = analyze(fromRows(rows.concat({ t: D0, model: B, metric: 'EstimatedTPMQuotaUsage', value: 9999 })).points);
  assert.equal(withEst.models[0].quotaUse.peakPerMinute, 9999);
  assert.ok(!ids(withEst).includes('no-estimate'));
});

test('daily use: every model summed per UTC day, partial days marked, the worst rolling 24 hours', () => {
  const series = [
    { model: A, points: [[D0 + 10 * 3600, 600], [D0 + 20 * 3600, 300], [D0 + DAY + 2 * 3600, 500]] },
    { model: B, points: [[D0 + 23 * 3600, 400], [D0 + DAY + 3600, 100]] },
  ];
  const d = dailyUse(series, { tpd: 1000, nearPct: 80 });
  assert.deepEqual(d.days.map(x => [x.day, x.total, x.utilization, x.partial]), [['2026-12-22', 1300, 1.3, true], ['2026-12-23', 600, 0.6, true]]);
  assert.equal(d.days[0].ranOutAt, '2026-12-22T23:00:00Z', 'the minute the running total reached the quota');
  assert.equal(d.days[0].nearAt, '2026-12-22T20:00:00Z');
  assert.deepEqual(d.days[0].byModel, [{ model: A, tokens: 900, share: 0.692 }, { model: B, tokens: 400, share: 0.308 }]);
  assert.equal(d.peakDay, '2026-12-22');
  assert.deepEqual([d.rolling24h.total, d.rolling24h.from, d.rolling24h.to], [1900, '2026-12-22T10:00:00Z', '2026-12-23T02:01:00Z']);
  assert.equal(d.rolling24h.covered, false, '10:00 to 02:01 the next day is 16 hours');
  const none = dailyUse(series);
  assert.equal(none.days[0].utilization, null);
  assert.equal(none.days[0].ranOutAt, null);
  assert.equal(dailyUse([]).rolling24h.total, 0);
  const whole = dailyUse([{ model: A, points: Array.from({ length: 1440 }, (_, i) => [D0 + i * 60, 1]) }]);
  assert.deepEqual([whole.days[0].partial, whole.days[0].total, whole.rolling24h.total], [false, 1440, 1440]);
});

test('--tpd: a UTC day over the quota is an error naming when it ran out and the largest models; the verdict is over_quota', () => {
  const pts = fromRows([...est(A, D0 + 8 * 3600, 10, 50_000_000), ...est(B, D0 + 12 * 3600, 4, 40_000_000), ...est(A, D0 + DAY, 10, 1_000_000)]).points;
  const r = analyze(pts, { tpd: 500_000_000 });
  assert.equal(r.verdict, 'over_quota');
  const f = r.findings.find(x => x.id === 'daily-quota-exceeded');
  assert.equal(f.severity, 'error');
  assert.equal(f.model, '(all models)');
  assert.match(f.message, /2026-12-22 \(UTC\) used 660,000,000 quota tokens across 2 models, 132% of the 500,000,000/);
  assert.match(f.message, /reached it in the minute at 2026-12-22T15:00:00Z/);
  assert.match(f.message, new RegExp(`Largest: ${A.replace(/\./g, '\\.')} 76%, ${B.replace(/\./g, '\\.')} 24%`));
  assert.ok(!ids(r).includes('daily-quota-rolling'), 'a day over already says it');
  assert.equal(r.daily.days[1].utilization, 0.02);
  assert.ok(!ids(analyze(pts)).some(i => i.startsWith('daily-')), 'no daily findings without --tpd');
  assert.ok(analyze(pts).daily.days.length === 2, 'daily totals are reported without --tpd');
});

test('--tpd: 24 hours over the quota across midnight is a warning; a day near it is a warning; less than a day is a note', () => {
  const pts = fromRows([...est(A, D0 + 14 * 3600, 10, 40_000_000), ...est(A, D0 + DAY, 10, 40_000_000)]).points;
  const r = analyze(pts, { tpd: 500_000_000 });
  assert.deepEqual(ids(r).filter(i => i.startsWith('daily')).sort(), ['daily-partial', 'daily-quota-near', 'daily-quota-near', 'daily-quota-rolling']);
  assert.equal(r.verdict, 'near_quota');
  assert.match(r.findings.find(f => f.id === 'daily-quota-rolling').message, /24 hours from 2026-12-22T14:00:00Z to 2026-12-23T09:01:00Z used 800,000,000 \(160%\)/);
  const short = analyze(fromRows(est(A, D0, 3, 1000)).points, { tpd: 1_000_000 });
  assert.deepEqual(ids(short).filter(i => i.startsWith('daily')), ['daily-partial']);
  assert.equal(short.verdict, 'ok');
  assert.throws(() => analyze(pts, { tpd: 0 }), /--tpd/);
  assert.throws(() => analyze(pts, { tpd: NaN }), /--tpd/);
});

test('CLI: --tpd and --burndown; text has the daily table; --fail on a day over; bad values are errors', () => {
  const f = path.join(dir, 'rows.json');
  fs.writeFileSync(f, JSON.stringify([...est(A, D0 + 8 * 3600, 10, 50_000_000), ...est(B, D0 + 12 * 3600, 4, 40_000_000)]));
  const t = cli(['--metrics', f, '--tpd', '500000000', '--fail']);
  assert.equal(t.status, 3, t.stderr);
  assert.match(t.stdout, /Tokens per day, all 2 models \(quota use, UTC\) against 500,000,000 a day:/);
  assert.match(t.stdout, /2026-12-22 {2}660,000,000 +132% +partial \(08:00–17:01\) +ran out 15:00/);
  assert.match(t.stdout, /error +daily-quota-exceeded +\(all models\)/);
  const j = JSON.parse(cli(['--metrics', f, '--tpd', '500000000', '--json']).stdout);
  assert.equal(j.daily.quota, 500000000);
  assert.equal(j.daily.days[0].ranOutAt, '2026-12-22T15:00:00Z');
  assert.equal(cli(['--metrics', f]).status, 0);
  for (const bad of ['0', '-5', 'abc', ' ']) {
    const r = cli(['--metrics', f, `--tpd=${bad}`]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--tpd takes the tokens-per-day quota/);
  }
  const g = path.join(dir, 'tokens.json');
  fs.writeFileSync(g, JSON.stringify([{ t: D0, model: A, metric: 'InputTokenCount', value: 100 }, { t: D0, model: A, metric: 'OutputTokenCount', value: 10 }]));
  assert.equal(JSON.parse(cli(['--metrics', g, '--burndown', `${A}=5`, '--json']).stdout).models[0].quotaUse.peakPerMinute, 150);
  assert.match(cli(['--metrics', g, '--burndown', 'x']).stderr, /--burndown takes MODEL=N or N/);
});
