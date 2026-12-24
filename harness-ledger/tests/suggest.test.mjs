// Suggestions: what is worth raising, raised once and remembered; the sinks (store, Slack, Lark, Langfuse), the CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ledger } from '../src/ledger.mjs';
import { assess } from '../src/assess.mjs';
import { parseRequests } from '../src/doctor.mjs';
import { mixedWorkload, demoRequests, DEMO_CLASS_MAP } from '../src/workload-demo.mjs';
import * as S from '../src/suggest.mjs';
import { DataStore } from '../../fleetops/src/store.mjs';
import { handleApi } from '../../fleetops/src/api.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const runCli = (args, env = {}) => new Promise(res => { const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } }); let out = '', err = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (err += d)); p.on('close', status => res({ status, stdout: out, stderr: err })); });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'suggest-'));
const demo = (() => { let x; return () => { if (!x) { const r = ledger(mixedWorkload(), {}); x = { r, A: assess(r, { classMap: DEMO_CLASS_MAP, requests: parseRequests(demoRequests().map(q => JSON.stringify(q)).join('\n')) }) }; } return x; }; })();
// a webhook receiver: records every POST, answers 200 (or what `status` says)
function receiver(status = 200, extra = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
    seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body: b ? JSON.parse(b) : null });
    if (extra[req.url]) { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify(extra[req.url])); }
    res.statusCode = status; res.end('{}');
  }); });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('suggestions: the changes worth raising, merged across goals, with sessions, confidence and a dry-run command', () => {
  const { r, A } = demo();
  const list = S.suggestions(r, A, { inputs: 'traces/', requests: 'gw.jsonl' });
  const by = Object.fromEntries(list.map(s => [s.change, s]));
  assert.ok(by['prompt-layout'] && by['tool-output-cap'] && by['cache-lifetime']);
  assert.ok(by['prompt-layout'].effects.cost < -0.1 && by['prompt-layout'].saves > 0);
  assert.equal(by['prompt-layout'].confidence, 'traces'); assert.equal(by['compact-cold'].confidence, 'model', 'a latency-only effect is modelled');
  assert.equal(by['prompt-layout'].command, 'aiinfra advise traces/ --goal cost --apply prompt-layout');
  assert.ok(by['tool-output-cap'].sessions.length && by['tool-output-cap'].sessions.every(x => x.harness === 'coding-agent'));
  const doc = list.find(s => s.change.startsWith('prefix-system-dynamic'));
  assert.ok(doc && doc.sessions.length === 0 && /--requests gw\.jsonl/.test(doc.command));
  assert.ok(list.some(s => s.change.startsWith('lint-')));
  assert.equal(new Set(list.map(s => s.id)).size, list.length);
  assert.notEqual(S.suggestions(r, A, { scope: 'team-a' })[0].id, list[0].id, 'ids are per scope');
  assert.ok(S.suggestions(r, A, { minGain: 0.9 }).every(s => !Object.keys(s.effects).length), 'a high bar keeps only the request-body findings');
  assert.ok(/doctor --demo$/.test(S.suggestions(r, A, { inputs: '--demo', requests: false }).find(s => s.change.startsWith('lint-')).command));
});

test('triage: raised once, raised again when it grows, silenced by dismiss, snooze until it expires, reopen', () => {
  const { r, A } = demo(), list = S.suggestions(r, A), st = { version: 1, items: {}, feedback: [] };
  const t0 = 1_900_000_000;
  let T = S.triage(list, st, { now: t0 }); assert.equal(T.fresh.length, list.length);
  T = S.triage(list, st, { now: t0 + 60 }); assert.equal(T.fresh.length, 0); assert.equal(T.open.length, list.length);
  const grown = list.map(s => (s.change === 'prompt-layout' ? { ...s, effects: { ...s.effects, cost: s.effects.cost * 2 } } : s));
  T = S.triage(grown, st, { now: t0 + 120 }); assert.deepEqual(T.fresh.map(s => s.change), ['prompt-layout']); assert.ok(T.fresh[0].again);
  const id = list.find(s => s.change === 'tool-output-cap').id;
  assert.equal(S.setStatus(st, id.slice(0, 6), 'dismissed', { by: 'hs', now: t0 }), id);
  T = S.triage(list, st, { now: t0 + 180 }); assert.ok(T.silenced.some(s => s.id === id && s.status === 'dismissed'));
  const sid = list.find(s => s.change === 'cache-lifetime').id;
  S.setStatus(st, sid, 'snoozed', { untilS: 3600, now: t0 });
  assert.ok(S.triage(list, st, { now: t0 + 1800 }).silenced.some(s => s.id === sid));
  assert.ok(S.triage(list, st, { now: t0 + 7200 }).open.some(s => s.id === sid), 'the snooze expired');
  S.setStatus(st, id, 'open', { now: t0 }); assert.ok(S.triage(list, st, { now: t0 + 9000 }).fresh.some(s => s.id === id), 'reopened: raised again');
  assert.throws(() => S.setStatus(st, 'zzzz', 'accepted'), /no suggestion/); assert.throws(() => S.setStatus(st, id, 'maybe'), /status/);
  assert.equal(st.feedback.length, 3); assert.equal(st.feedback[0].by, 'hs');
  assert.equal(S.duration('12h'), 43200); assert.equal(S.duration(), 604800); assert.throws(() => S.duration('soon'), /--for/);
  const T2 = S.triage(list, st, { now: t0 + 9001 });
  assert.match(S.suggestText(T2), /no new suggestions/); assert.match(S.suggestText(T2, { all: true }), /dry run: aiinfra/);
  assert.match(S.suggestText({ fresh: [], open: [], silenced: [] }), /^no suggestions/);
});

test('sinks: Slack and Lark payloads, dry runs send nothing, live posts; Langfuse comments on the affected sessions', async () => {
  const { r, A } = demo(), list = S.suggestions(r, A);
  const sl = S.slackPayload(list, { link: 'http://grafana/d/x' });
  assert.equal(sl.blocks[0].type, 'header'); assert.ok(sl.blocks.some(b => b.type === 'actions')); assert.match(sl.text, /AIInfraTools/);
  const lk = S.larkPayload(list.slice(0, 2), { link: 'http://grafana' });
  assert.equal(lk.msg_type, 'interactive'); assert.equal(lk.card.elements.at(-1).tag, 'action');
  assert.equal(S.larkPayload(list.slice(0, 1)).card.elements.at(-1).tag, 'hr');
  let calls = 0; const f = () => { calls++; };
  assert.deepEqual(await S.sendWebhook('slack', 'http://x', [], {}), { sent: 0 });
  const dry = await S.sendWebhook('slack', 'http://x', list, { fetchImpl: f }); assert.ok(dry.dryRun); assert.equal(calls, 0);
  const lfDry = await S.sendLangfuse(list, { fetchImpl: f }); assert.ok(lfDry.dryRun); assert.equal(calls, 0);
  assert.deepEqual(await S.sendLangfuse([{ ...list[0], sessions: [] }], {}), { sent: 0 });
  await assert.rejects(S.sendLangfuse(list, { live: true }), /LANGFUSE_HOST/);
  const W = await receiver(), bad = await receiver(500), LF = await receiver(200, { '/api/public/projects': { data: [{ id: 'proj-1' }] } });
  try {
    const ok = await S.sendWebhook('lark', W.url + '/hook', list.slice(0, 3), { live: true });
    assert.equal(ok.sent, 3); assert.equal(W.seen[0].body.msg_type, 'interactive');
    const no = await S.sendWebhook('slack', bad.url, list.slice(0, 1), { live: true }); assert.equal(no.sent, 0); assert.equal(no.status, 500);
    const down = await S.sendWebhook('slack', 'http://127.0.0.1:9/x', list.slice(0, 1), { live: true }); assert.ok(down.error);
    const withSessions = list.filter(s => s.sessions.length).slice(0, 2);
    const lf = await S.sendLangfuse(withSessions, { host: LF.url + '/', publicKey: 'pk', secretKey: 'sk', live: true, perSuggestion: 2 });
    assert.equal(lf.sent, 4); const posts = LF.seen.filter(x => x.url === '/api/public/comments');
    assert.equal(posts[0].body.projectId, 'proj-1'); assert.equal(posts[0].body.objectType, 'SESSION'); assert.equal(posts[0].body.objectId, withSessions[0].sessions[0].session);
    assert.equal(posts[0].auth, 'Basic ' + Buffer.from('pk:sk').toString('base64')); assert.ok(posts[0].body.content.length <= 3000);
    const lf2 = await S.sendLangfuse(withSessions.slice(0, 1), { host: bad.url, publicKey: 'p', secretKey: 's', projectId: 'given', live: true, perSuggestion: 1 });
    assert.equal(lf2.sent, 0); assert.equal(lf2.errors.length, 1);
    const lf3 = await S.sendLangfuse(withSessions.slice(0, 1), { host: bad.url, publicKey: 'p', secretKey: 's', live: true });
    assert.match(lf3.error, /projects: HTTP 500/);
  } finally { W.srv.close(); bad.srv.close(); LF.srv.close(); }
});

test('store and API: suggestion records, the latest per id, open ones for the Grafana panel', () => {
  const { r, A } = demo(), list = S.suggestions(r, A), st = { version: 1, items: {}, feedback: [] }, dir = tmp(), store = new DataStore(dir);
  const t0 = 1_900_000_000, T = S.triage(list, st, { now: t0 });
  assert.equal(store.append('suggestion', S.storeRecords(T, { now: t0 })).written, list.length);
  S.setStatus(st, T.open[0].id, 'dismissed', { now: t0 + 10 });
  store.append('suggestion', S.storeRecords(S.triage(list, st, { now: t0 + 20 }), { now: t0 + 20 }));
  const res = handleApi(store, { tenant: '*' }, 'GET', '/api/suggestions?status=open');
  const open = JSON.parse(res.body); assert.equal(res.status, 200); assert.equal(open.length, list.length - 1);
  assert.ok(open.every(x => x.status === 'open' && 'effectPct' in x && x.time));
  const all = JSON.parse(handleApi(store, { tenant: '*' }, 'GET', '/api/suggestions').body); assert.equal(all.length, list.length);
  assert.equal(all.find(x => x.id === T.open[0].id).status, 'dismissed');
});

test('CLI: suggest (state, sinks as dry runs and live, store), list, accept, snooze, reopen, watch', async () => {
  const dir = tmp(), state = path.join(dir, 's.json'), jl = path.join(dir, 'new.jsonl'), store = path.join(dir, 'store');
  let p = await runCli(['suggest', '--demo', '--state', state, '--jsonl', jl, '--store', store, '--slack', 'http://example.invalid/hook', '--langfuse']);
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /• \[[0-9a-f]{10}\] /); assert.match(p.stdout, /dry run: would send \d+ suggestions to slack/);
  assert.match(p.stdout, /dry run: would post \d+ comments on Langfuse sessions/); assert.match(p.stdout, /records → fleetops store/);
  assert.match(p.stdout, /not marked as raised: the next run raises these again/);
  const raised = fs.readFileSync(jl, 'utf8').trim().split('\n').length; assert.ok(raised >= 5);
  // Slack and Langfuse were dry runs, so nothing was delivered: this run (no remote sinks) raises the same ones again
  p = await runCli(['suggest', '--demo', '--state', state, '--jsonl', jl, '--json']);
  assert.equal(JSON.parse(p.stdout).fresh.length, raised);
  p = await runCli(['suggest', '--demo', '--state', state, '--jsonl', jl, '--json']);
  const J = JSON.parse(p.stdout); assert.equal(J.fresh.length, 0); assert.equal(J.open.length, raised);
  assert.equal(fs.readFileSync(jl, 'utf8').trim().split('\n').length, 2 * raised, 'nothing new appended');
  const id = J.open[0].id;
  p = await runCli(['suggest', 'accept', id.slice(0, 7), '--state', state, '--by', 'hs']); assert.equal(p.stdout.trim(), `${id}: accepted`);
  p = await runCli(['suggest', 'snooze', J.open[1].id, '--for', '2d', '--state', state]); assert.equal(p.status, 0);
  p = await runCli(['suggest', 'list', '--state', state]); assert.match(p.stdout, /accepted/); assert.match(p.stdout, /snoozed .*until/);
  p = await runCli(['suggest', 'list', '--state', state, '--json']); assert.equal(JSON.parse(p.stdout).items.length, raised);
  p = await runCli(['suggest', 'reopen', id, '--state', state]); assert.equal(p.status, 0);
  p = await runCli(['suggest', 'dismiss', '--state', state]); assert.equal(p.status, 2);
  p = await runCli(['suggest', 'list', '--state', path.join(dir, 'none.json')]); assert.match(p.stdout, /no suggestions/);
  p = await runCli(['suggest', '--demo', '--state', state, '--slack']); assert.equal(p.status, 2); assert.match(p.stderr, /SLACK_WEBHOOK_URL/);
  const W = await receiver();
  try {
    p = await runCli(['suggest', '--demo', '--state', path.join(dir, 'live.json'), '--lark', '--live', '--link', 'http://grafana'], { LARK_WEBHOOK_URL: W.url });
    assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /\d+ sent to lark/); assert.equal(W.seen.length, 1); assert.equal(W.seen[0].body.card.elements.at(-1).tag, 'action');
    p = await runCli(['suggest', '--demo', '--state', path.join(dir, 'w.json'), '--watch', '1', '--max-cycles', '2']);
    assert.equal(p.status, 0, p.stderr); assert.equal((p.stdout.match(/^--- /gm) || []).length, 2); assert.match(p.stdout, /no new suggestions/);
  } finally { W.srv.close(); }
  p = await runCli(['suggest', '--demo', '--state', path.join(dir, 'f.json'), '--slack', 'http://127.0.0.1:9/x', '--live']);
  assert.equal(p.status, 1); assert.match(p.stdout, /failed/);
});

test('models without an example price are priced relatively, and an empty answer says why', async () => {
  const dir = tmp(), proj = path.join(dir, 'proj'); fs.mkdirSync(proj);
  const { demoInputs } = await import('../src/demo.mjs');
  fs.writeFileSync(path.join(proj, 's.jsonl'), demoInputs().files[0].text.replace(/claude-sonnet-4-5[-0-9]*/g, 'claude-new-model-9'));
  let p = await runCli(['suggest', proj, '--no-state']);
  assert.equal(p.status, 0, p.stderr); assert.match(p.stderr, /no example price for claude-new-model-9: costs are in relative units/);
  assert.match(p.stdout, /cost per month -\d+% on your recorded calls {2}·/); assert.ok(!/saves about \$/.test(p.stdout), 'no dollars from relative prices');
  p = await runCli(['suggest', proj, '--no-state', '--min-gain', '0.95']);
  assert.match(p.stdout, /^no suggestions\n {2}nothing moves a goal by 95% or more \(--min-gain\); the largest: tool-output-cap cost -\d+%/);
  assert.match(p.stdout, /carry no timings/); assert.match(p.stdout, /the full menu: aiinfra assess/);
  p = await runCli(['assess', proj, '--goals', 'cost']); assert.match(p.stdout, /\d+(\.\d)? units → \d+(\.\d)? units/); assert.match(p.stdout, /Prices are relative/);
  p = await runCli(['advise', proj, '--goal', 'cost', '--apply', 'prompt-layout', '--md']); assert.match(p.stdout, /\| cost \| \d+(\.\d)? units \|/);
});
