// `data import app-log` on job output saved with `kubectl logs --timestamps` (docs/SIGNALS.md names that form): each
// line starts with an RFC 3339 time and then the line as the job wrote it. lineTime() reads "time word rest" as
// journalctl's time, host and message, so ncclLog dropped the word after the time. For an NCCL line that word is the
// host:pid:tid prefix that names the node and rank: without --node the line was dropped, and with --node it was filed
// under that node with no rank, whichever host wrote it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Logs from '../src/adapters/logs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '../tools/fleetops.mjs');
const T0 = Date.UTC(2026, 10, 23, 10, 0, 0) / 1000;

// NCCL's own line prefix is "host:pid:tid [cudaDev]" (the same lines as fixtures/signals/train.log), here with the
// nanosecond RFC 3339 time kubectl puts in front.
const IB = 'gpu-a02:3412:3501 [5] NCCL WARN NET/IB : Got completion from peer 10.0.0.12<45678> with error 12, opcode 0';
const CUDA = "gpu-a03:3412:3501 [2] NCCL WARN Cuda failure 'unspecified launch failure'";
const stamped = (s, line) => `${new Date((T0 + s) * 1000).toISOString().replace('Z', '000000Z')} ${line}`;

test('app-log: a kubectl --timestamps NCCL line keeps its host:pid:tid prefix (node and rank) and takes its time', () => {
  const r = Logs.ncclLog([stamped(60, IB), stamped(120, CUDA)].join('\n'), { t: T0 });
  assert.equal(r.length, 2, 'both lines are read without --node');
  assert.deepEqual(r.map(x => [x.t, x.node, x.rank, x.code]), [[T0 + 60, 'gpu-a02', 5, 'nccl_ib_error'], [T0 + 120, 'gpu-a03', 2, 'nccl_cuda_failure']]);
  assert.equal(r[0].msg, IB, 'the message is the line as the job wrote it');
});

test('app-log: the line names its own host over --node, as it does without a timestamp', () => {
  const [plain] = Logs.ncclLog(IB, { node: 'gpu-a01', t: T0 });
  const [timed] = Logs.ncclLog(stamped(60, IB), { node: 'gpu-a01', t: T0 });
  assert.equal(plain.node, 'gpu-a02');
  assert.equal(timed.node, 'gpu-a02');
  assert.equal(timed.rank, 5);
});

test('app-log: a PyTorch [rankN]: line with a timestamp keeps its rank; a time with an offset still reads', () => {
  const [r] = Logs.ncclLog(`2026-11-23T10:15:00.120+00:00 [rank3]:[E1123 10:15:00.120456 ProcessGroupNCCL.cpp:616] Watchdog caught collective operation timeout: WorkNCCL(SeqNum=4821, OpType=ALLREDUCE, NumelIn=1, NumelOut=1, Timeout(ms)=600000) ran for 600042 milliseconds before timing out.`, { node: 'gpu-a01', t: T0 });
  assert.equal(r.code, 'nccl_timeout');
  assert.equal(r.rank, 3);
  assert.equal(r.t, T0 + 900.12);
  assert.match(r.msg, /^\[rank3\]:/);
});

test('fleetops data import app-log: kubectl --timestamps lines are written under the host each names', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-applog-'));
  const f = path.join(dir, 'train.log'), store = path.join(dir, 'store');
  fs.writeFileSync(f, [IB, stamped(60, IB), stamped(120, CUDA)].join('\n') + '\n');
  const imp = spawnSync(process.execPath, [CLI, 'data', 'import', 'app-log', f, '--store', store, '--t', new Date(T0 * 1000).toISOString()], { encoding: 'utf8' });
  assert.equal(imp.status, 0, imp.stderr);
  assert.match(imp.stdout, /log: 3 written/);
  const q = spawnSync(process.execPath, [CLI, 'data', 'query', 'log', '--store', store, '--json'], { encoding: 'utf8' });
  assert.equal(q.status, 0, q.stderr);
  const recs = JSON.parse(q.stdout).records;
  assert.deepEqual(recs.map(x => [x.t, x.node, x.rank]).sort((a, b) => a[0] - b[0]), [[T0, 'gpu-a02', 5], [T0 + 60, 'gpu-a02', 5], [T0 + 120, 'gpu-a03', 2]]);
});
